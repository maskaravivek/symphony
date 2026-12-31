import { generatedOutput, unstagedCacheChanges } from './generatedArtifacts.js';
import { readRunState } from '../status/runState.js';
import { ownsLinkedWorktree } from '../workspace/linkedWorktrees.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { WorkspaceConfig } from '../workflow/types.js';
import { safeStoragePath } from './paths.js';

const exec = promisify(execFile);
const git = async (cwd: string, ...args: string[]) => (await exec('git', args, { cwd, timeout: 15_000 })).stdout.trim();
const exists = (file: string) => fs.lstat(file).then(() => true, () => false);

/**
 * Linked worktrees only need HEAD accounted for remotely. Legacy clones must have every local
 * branch and tag accounted for, but release tags often point at commits that no remote branch
 * reaches (squash-merged release commits), so a tag the remote already holds at the same object
 * is treated as published. The remote lookup never fetches; if it fails, the clone stays protected.
 */
async function hasUnpublishedCommits(workspace: string, linked: boolean): Promise<boolean> {
  const revs = linked ? ['HEAD'] : ['HEAD', '--branches', '--tags'];
  if (!(await git(workspace, 'rev-list', ...revs, '--not', '--remotes'))) return false;
  if (linked) return true;
  const published = await publishedTagRefs(workspace);
  if (published === null || published.length === 0) return true;
  return Boolean(await git(workspace, 'rev-list', ...revs, '--not', '--remotes', ...published));
}

/** Local tag refs whose object the remote holds under the same name; null when the remote cannot be read. */
async function publishedTagRefs(workspace: string): Promise<string[] | null> {
  try {
    const remote = new Map<string, string>();
    for (const line of (await git(workspace, 'ls-remote', '--tags', '--refs', 'origin')).split('\n')) {
      const [sha, ref] = line.split('\t');
      if (sha && ref) remote.set(ref, sha);
    }
    const published: string[] = [];
    for (const line of (await git(workspace, 'show-ref', '--tags').catch(() => '')).split('\n')) {
      const [sha, ref] = line.split(' ');
      if (sha && ref && remote.get(ref) === sha) published.push(ref);
    }
    return published;
  } catch {
    return null;
  }
}

const REMOVAL_MARKER = 'removal-interrupted.json';

/**
 * Records that removing this checkout failed after it was judged disposable. The marker is a copy of the
 * run state at that moment, so it stops applying as soon as another run uses the workspace.
 */
export async function markRemovalInterrupted(workspace: string): Promise<void> {
  const artifacts = path.join(workspace, '.symphony');
  if (!(await exists(path.join(artifacts, 'run.json')))) return;
  await fs.copyFile(path.join(artifacts, 'run.json'), path.join(artifacts, REMOVAL_MARKER));
}

async function removalWasInterrupted(workspace: string): Promise<boolean> {
  const artifacts = path.join(workspace, '.symphony');
  const [state, marker] = await Promise.all(['run.json', REMOVAL_MARKER].map(name => fs.readFile(path.join(artifacts, name)).catch(() => null)));
  return Boolean(state && marker && state.equals(marker));
}

/** All local branches must be represented in remote-tracking refs. Never fetch or reset here. */
export async function disposableCheckout(workspace: string, config?: Pick<WorkspaceConfig, 'root' | 'generated_outputs'>): Promise<boolean> {
  return (await protectedWorkReason(workspace, config)) === null;
}

/** What makes a checkout unsafe to delete, in words for the operator; null when it is disposable. */
export async function protectedWorkReason(workspace: string, config?: Pick<WorkspaceConfig, 'root' | 'generated_outputs'>): Promise<string | null> {
  try {
    if (!(await safeStoragePath(workspace))) return 'unsafe storage path';
    const gitDir = await fs.lstat(path.join(workspace, '.git'));
    const linked = Boolean(config && await ownsLinkedWorktree(config.root, workspace));
    if ((!gitDir.isDirectory() && !linked) || gitDir.isSymbolicLink()) return 'not a checkout Symphony owns';
    const dirty = (await exec('git', ['status', '--porcelain=v1', '-z', '--untracked-files=all'], { cwd: workspace, timeout: 15_000 })).stdout;
    if (dirty) {
      const entries = dirty.split('\0').filter(Boolean);
      const uncommitted = (entry: string) => `uncommitted change in ${entry.slice(3)}${entries.length > 1 ? ` (${entries.length} changed files in all)` : ''}`;
      if (!linked) return uncommitted(entries[0]!);
      const caches = new Set(unstagedCacheChanges(dirty));
      // Only missing tracked files, in a slot with no run state or one whose own removal failed part way,
      // is what an interrupted removal leaves behind. Everything in it is still in Git, so nothing is lost.
      const halfRemoved = entries.every(entry => entry.startsWith(' D '))
        && (!(await exists(path.join(workspace, '.symphony', 'run.json'))) || await removalWasInterrupted(workspace));
      for (const entry of halfRemoved ? [] : entries) {
        if ((entry.startsWith(' M ') || entry.startsWith(' D ')) && caches.has(entry.slice(3))) continue;
        if (entry === ' M .symphony/verification.json' && await archivedTerminalEvidence(workspace)) continue;
        return uncommitted(entry);
      }
    }
    if (await git(workspace, 'stash', 'list')) return 'stashed changes';
    for (const marker of ['MERGE_HEAD', 'REBASE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply']) {
      if (await exists(path.resolve(workspace, await git(workspace, 'rev-parse', '--git-path', marker)))) return 'a merge, rebase, cherry-pick or revert is in progress';
    }
    if (await hasUnpublishedCommits(workspace, linked)) return 'commits that are not pushed';
    // Only known generated ignored directories may disappear with the checkout.
    const { stdout: ignored } = await exec('git', ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'], { cwd: workspace, timeout: 15_000 });
    for (const name of ignored.split('\0').filter(Boolean)) {
      // Tracked configuration within .symphony makes Git enumerate ignored artifacts individually.
      if (name.startsWith('.symphony/') || generatedOutput(name, linked ? config?.generated_outputs : undefined)) continue;
      if (/(^|\/)(\.symphony|node_modules|\.next|\.turbo|\.gradle|\.kotlin|\.cxx|\.build|\.swiftpm|DerivedData|dist|build|coverage)\/$/.test(name)) continue;
      // Android setup may generate this file. Credentials/custom settings remain protected.
      if (/(^|\/)local.properties$/.test(name)) {
        const contents = await fs.readFile(path.join(workspace, name), 'utf8');
        if (contents.split('\n').every(line => !line.trim() || line.startsWith('#') || /^sdk\.dir=/.test(line))) continue;
      }
      // Wrangler's own folder is ignored whole, so its children are not listed. Its cache and tmp
      // are disposable; local dev state (.wrangler/state) may hold data and stays protected.
      if (/(^|\/)\.wrangler\/$/.test(name)) {
        const children = await fs.readdir(path.join(workspace, name));
        if (children.every(child => child === 'cache' || child === 'tmp')) continue;
      }
      return `ignored path ${name} is not a known generated output (list it under workspace.generated_outputs if it is safe to delete)`;
    }
    return null;
  } catch {
    return 'the checkout could not be inspected';
  }
}

/** Only the exact runtime evidence already captured for this terminal session may be released. */
async function archivedTerminalEvidence(workspace: string): Promise<boolean> {
  const state = await readRunState(workspace);
  if (!state || !['completed', 'failed', 'cancelled'].includes(state.status) || !state.session_artifact_dir) return false;
  const artifacts = path.resolve(state.session_artifact_dir);
  if (!artifacts.startsWith(path.join(path.resolve(workspace), '.symphony', 'runs') + path.sep)) return false;
  const source = path.join(workspace, '.symphony', 'verification.json');
  const snapshot = path.join(artifacts, 'verification.json');
  if (!(await safeStoragePath(source)) || !(await safeStoragePath(snapshot))) return false;
  const [current, archived] = await Promise.all([fs.readFile(source), fs.readFile(snapshot)]);
  const value = JSON.parse(current.toString());
  return current.equals(archived) && value.version === 1 && Array.isArray(value.evidence)
    && value.head_sha === await git(workspace, 'rev-parse', 'HEAD');
}

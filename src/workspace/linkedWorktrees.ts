import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { WorkspaceConfig } from '../workflow/types.js';
import { safeStoragePath } from '../storage/paths.js';
import { DispatchDeferredError } from '../storage/policy.js';
import { disposableCheckout } from '../storage/checkoutSafety.js';
import { readRunState } from '../status/runState.js';
import { hasLivePreparation } from './preparation.js';
import { log } from '../utils/log.js';

const exec = promisify(execFile);
const git = async (cwd: string, args: string[], signal?: AbortSignal) => (await exec('git', args, { cwd, signal, timeout: 120_000, maxBuffer: 8 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } })).stdout.trim();
const queues = new Map<string, Promise<unknown>>();
const mirrorFor = (root: string) => path.join(root, '.symphony', 'repository.git');
const markerName = 'symphony-workspace.json';

/**
 * Git errors that mean the local object store lost objects it claims to have (a mirror damaged on disk), as opposed
 * to a network or auth failure. Fetching against such a store fails every time until it is repaired.
 */
const CORRUPT_OBJECTS = /unresolved delta|invalid index-pack output|did not send all necessary objects|missing (blob|tree|commit) [0-9a-f]{7,}|bad object [0-9a-f]{7,}|unable to read [0-9a-f]{7,}|object file \S+ is (corrupt|empty)|loose object [0-9a-f]{7,}.* is corrupt|packfile .* (is corrupt|cannot be accessed)/i;

export const looksLikeCorruptObjects = (text: string): boolean => CORRUPT_OBJECTS.test(text);

/**
 * Re-downloads every object from origin into the repository a workspace uses (the shared mirror for linked
 * worktrees), without trusting what is already there. Only adds objects: worktrees, branches and local work are
 * untouched. Repairs of one repository are serialized.
 */
export async function repairWorkspaceObjects(workspace: string, signal?: AbortSignal): Promise<string> {
  const common = await git(workspace, ['rev-parse', '--path-format=absolute', '--git-common-dir'], signal);
  const previous = queues.get(common) ?? Promise.resolve();
  const repair = previous.catch(() => undefined).then(async () => {
    await exec('git', ['-C', common, 'fetch', '--quiet', '--refetch', 'origin'], {
      signal, timeout: 30 * 60_000, maxBuffer: 8 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
  });
  queues.set(common, repair);
  try {
    await repair;
  } finally {
    if (queues.get(common) === repair) queues.delete(common);
  }
  return common;
}

/** Only our own mirror and per-worktree ownership record grant cleanup/reuse authority. */
export async function ownsLinkedWorktree(root: string, workspace: string): Promise<boolean> {
  try {
    if (!(await safeStoragePath(workspace))) return false;
    const entry = await fs.lstat(path.join(workspace, '.git'));
    if (!entry.isFile() || entry.isSymbolicLink()) return false;
    const mirror = await fs.realpath(mirrorFor(root));
    if (await fs.realpath(await git(workspace, ['rev-parse', '--path-format=absolute', '--git-common-dir'])) !== mirror) return false;
    const gitDir = await git(workspace, ['rev-parse', '--absolute-git-dir']);
    const realDir = await fs.realpath(gitDir);
    if (!realDir.startsWith(`${mirror}${path.sep}worktrees${path.sep}`)) return false;
    const record = JSON.parse(await fs.readFile(path.join(realDir, markerName), 'utf8'));
    return record.version === 1 && record.root === await fs.realpath(root) && record.workspace === await fs.realpath(workspace);
  } catch { return false; }
}

/**
 * The mirror is a dissociated bare clone, so it never depends on the source path after creation.
 * A checkout that was moved (its old path is no longer a Git checkout) and still has the mirror's
 * origin is the same source: record the new path instead of refusing every dispatch.
 */
async function sameOrMovedSource(mirror: string, manifest: string, record: { source?: unknown }, source: string): Promise<boolean> {
  if (record.source === source) return true;
  if (typeof record.source !== 'string') return false;
  const oldStillCheckout = await git(record.source, ['rev-parse', '--show-toplevel']).then(top => top === record.source, () => false);
  if (oldStillCheckout) return false;
  const [mirrorOrigin, sourceOrigin] = await Promise.all([
    git(mirror, ['remote', 'get-url', 'origin']).catch(() => null),
    git(source, ['remote', 'get-url', 'origin']).catch(() => null),
  ]);
  if (!mirrorOrigin || mirrorOrigin !== sourceOrigin) return false;
  await fs.writeFile(manifest, JSON.stringify({ ...record, source }), { mode: 0o600 });
  log('info', 'shared_repository_source_moved', { event: 'shared_repository_source_moved', previous_source: record.source, source });
  return true;
}

/** Serializes mirror creation/fetch/worktree registration within the workflow lease. */
export async function ensureLinkedWorktree(config: WorkspaceConfig, workspace: string, signal?: AbortSignal, preserveWork = false): Promise<void> {
  if (!config.checkout) return;
  const previous = queues.get(config.root) ?? Promise.resolve();
  const next = previous.catch(() => {}).then(() => prepare(config, workspace, signal, preserveWork));
  queues.set(config.root, next);
  try { await next; } finally { if (queues.get(config.root) === next) queues.delete(config.root); }
}

async function prepare(config: WorkspaceConfig, workspace: string, signal?: AbortSignal, preserveWork = false): Promise<void> {
  signal?.throwIfAborted();
  const checkout = config.checkout!;
  await fs.mkdir(workspace, { recursive: true });
  if (!(await safeStoragePath(config.root)) || !(await safeStoragePath(workspace))) throw new DispatchDeferredError('Unsafe linked workspace path');
  const root = await fs.realpath(config.root), target = await fs.realpath(workspace), source = await fs.realpath(checkout.source);
  if (source === target || source.startsWith(`${root}${path.sep}`) || root.startsWith(`${source}${path.sep}`)) throw new Error('Source checkout must be outside the managed workspace root');
  const gitEntry = await fs.lstat(path.join(workspace, '.git')).catch(() => null);
  if (gitEntry?.isFile()) {
    if (!(await ownsLinkedWorktree(config.root, workspace))) throw new DispatchDeferredError('Preserving an unowned linked worktree');
    const manifest = path.join(root, '.symphony', 'repository.json');
    const record = JSON.parse(await fs.readFile(manifest, 'utf8'));
    if (!(await sameOrMovedSource(mirrorFor(root), manifest, record, source))) throw new DispatchDeferredError('Shared repository belongs to a different source checkout');
    if (!preserveWork && !(await disposableCheckout(workspace, config))) throw new DispatchDeferredError('Linked workspace contains protected work');
    return; // before_run fetches the task base; never reset a resumed workspace here.
  }
  if (gitEntry) {
    if (gitEntry.isDirectory() && !gitEntry.isSymbolicLink()) {
      if (await git(workspace, ['remote', 'get-url', 'origin']) !== await git(source, ['remote', 'get-url', 'origin'])) throw new DispatchDeferredError('Preserving a legacy checkout from a different repository');
      if (await git(workspace, ['rev-parse', '--show-toplevel']) !== target) throw new DispatchDeferredError('Preserving an invalid legacy checkout');
      // Dirty/unpublished clones stay intact for recovery. A clean clone can be
      // replaced while moving its ignored dependencies/artifacts, never copying them.
      if (preserveWork) return;
      if (!(await disposableCheckout(workspace))) throw new DispatchDeferredError('Legacy workspace contains protected work');
      const ignored = (await exec('git', ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'], { cwd: workspace })).stdout.split('\0').filter(Boolean);
      const backup = `${workspace}.legacy-${randomUUID()}`;
      await fs.rename(workspace, backup);
      await fs.mkdir(workspace);
      const moved: string[] = [];
      try {
        await prepare(config, workspace, signal);
        for (const name of ignored) {
          const from = path.join(backup, name), to = path.join(workspace, name);
          if (await fs.lstat(to).catch(() => null)) throw new Error('New checkout conflicts with preserved cache');
          await fs.mkdir(path.dirname(to), { recursive: true });
          await fs.rename(from, to); moved.push(name);
        }
        await fs.rm(backup, { recursive: true, force: true });
      } catch (error) {
        // Roll back known owned work only; leave any uncertain checkout/backup intact.
        for (const name of moved.reverse()) {
          await fs.mkdir(path.dirname(path.join(backup, name)), { recursive: true });
          await fs.rename(path.join(workspace, name), path.join(backup, name));
        }
        if (await ownsLinkedWorktree(config.root, workspace)) {
          await removeLinkedWorktree(config, workspace);
          await fs.rename(backup, workspace);
        }
        throw error;
      }
      return;
    }
    throw new DispatchDeferredError('Preserving unknown Git metadata');
  }
  const entries = await fs.readdir(workspace);
  if (entries.some(name => name !== '.symphony')) throw new DispatchDeferredError('Preserving files in an uninitialized workspace');
  const metadata = path.join(root, '.symphony');
  await fs.mkdir(metadata, { recursive: true });
  if (!(await safeStoragePath(metadata))) throw new Error('Unsafe repository metadata path');
  const mirror = mirrorFor(root), manifest = path.join(metadata, 'repository.json');
  const existing = await fs.lstat(mirror).catch(() => null);
  if (existing) {
    if (!existing.isDirectory() || existing.isSymbolicLink() || !(await safeStoragePath(mirror))) throw new Error('Unsafe shared repository');
    const record = JSON.parse(await fs.readFile(manifest, 'utf8'));
    if (!(await sameOrMovedSource(mirror, manifest, record, source))) throw new Error('Shared repository belongs to a different source checkout');
  } else {
    if (await git(source, ['rev-parse', '--show-toplevel']) !== source) throw new Error('Invalid source checkout');
    const remote = await git(source, ['remote', 'get-url', 'origin']);
    const temporary = `${mirror}.creating`;
    const ownerFile = `${temporary}.json`;
    if (await fs.lstat(temporary).catch(() => null)) {
      const owner = await fs.readFile(ownerFile, 'utf8').then(JSON.parse, () => null);
      if (owner?.source !== source || !(await safeStoragePath(temporary))) throw new DispatchDeferredError('Unowned interrupted repository initialization');
      await fs.rm(temporary, { recursive: true, force: true });
    }
    await fs.writeFile(ownerFile, JSON.stringify({ source }), { mode: 0o600 });
    await git(metadata, ['clone', '--bare', '--local', '--dissociate', source, temporary], signal);
    await git(temporary, ['remote', 'set-url', 'origin', remote], signal);
    await git(temporary, ['config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*'], signal);
    await git(temporary, ['fetch', '--no-tags', 'origin', `+refs/heads/${checkout.base_branch}:refs/remotes/origin/${checkout.base_branch}`], signal);
    await fs.writeFile(manifest, JSON.stringify({ version: 1, source }), { mode: 0o600 });
    await fs.rename(temporary, mirror);
    await fs.rm(ownerFile, { force: true });
  }
  const exclude = path.join(mirror, 'info', 'exclude');
  await fs.mkdir(path.dirname(exclude), { recursive: true });
  const ignored = await fs.readFile(exclude, 'utf8').catch(() => '');
  if (!ignored.split('\n').includes('.symphony/')) await fs.appendFile(exclude, '\n.symphony/\n');
  // Prompts/artifacts may have been allocated before source checkout creation.
  const artifacts = path.join(workspace, '.symphony');
  const saved = `${workspace}.symphony-artifacts`;
  const hasArtifacts = await fs.lstat(artifacts).catch(() => null);
  if (hasArtifacts) await fs.rename(artifacts, saved);
  try {
    await git(mirror, ['worktree', 'add', '--detach', workspace, `refs/remotes/origin/${checkout.base_branch}`], signal);
    const gitDir = await git(workspace, ['rev-parse', '--absolute-git-dir']);
    await fs.writeFile(path.join(gitDir, markerName), JSON.stringify({ version: 1, root, workspace: target }), { mode: 0o600 });
  } finally {
    if (hasArtifacts) { await fs.mkdir(workspace, { recursive: true }); await fs.rename(saved, artifacts); }
  }
}

/** Managed worktree removal must unregister it, never recursively remove its .git file. */
export async function removeLinkedWorktree(config: WorkspaceConfig, workspace: string): Promise<void> {
  if (!(await ownsLinkedWorktree(config.root, workspace)) || !(await disposableCheckout(workspace, config))) throw new DispatchDeferredError('Linked workspace contains protected work');
  // Ignored build artifacts are intentionally evicted only after the safety check.
  await git(mirrorFor(config.root), ['worktree', 'remove', '--force', workspace]);
}


/** A warm idle slot can retain a branch after its run artifacts have been archived. */
export async function releaseIdleTaskBranch(config: WorkspaceConfig, workspace: string, branch: string, signal?: AbortSignal): Promise<void> {
  if (!config.checkout || !branch) return;
  const previous = queues.get(config.root) ?? Promise.resolve();
  const next = previous.catch(() => {}).then(async () => {
    const target = await fs.realpath(workspace);
    const records = (await git(mirrorFor(config.root), ['worktree', 'list', '--porcelain', '-z'], signal)).split('\0\0');
    for (const record of records) {
      const fields = record.split('\0');
      if (!fields.includes(`branch refs/heads/${branch}`)) continue;
      const other = fields.find(field => field.startsWith('worktree '))?.slice(9);
      if (!other || await fs.realpath(other) === target) continue;
      const state = await readRunState(other);
      const reserved = state && ['preparing', 'agent-running', 'finalizing', 'paused', 'retry-wait'].includes(state.status);
      if (reserved || await hasLivePreparation(other) || !(await ownsLinkedWorktree(config.root, other)) ||
          !(await disposableCheckout(other, config))) {
        throw new DispatchDeferredError(`Task branch ${branch} belongs to a protected workspace`);
      }
      // Detaching at HEAD preserves every commit, source file, dependency and cache.
      await git(other, ['checkout', '--detach', 'HEAD'], signal);
    }
  });
  queues.set(config.root, next);
  try { await next; } finally { if (queues.get(config.root) === next) queues.delete(config.root); }
}

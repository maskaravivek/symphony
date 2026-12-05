import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

import { log } from '../utils/log.js';

/**
 * Where a workflow's text comes from. By default it is the file on disk. With a ref such as
 * `origin/main` it is that file as committed on the ref, so the branch someone left the checkout
 * on, or an uncommitted edit, cannot change what Symphony runs.
 */
const execFileAsync = promisify(execFile);
const refs = new Map<string, string>();
const lastFetch = new Map<string, number>();
const warned = new Set<string>();
let fetchEnabled = false;
const FETCH_INTERVAL_MS = 60_000;

const git = async (cwd: string, args: string[], timeout: number) => (await execFileAsync('git', args, {
  cwd, timeout, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0',
    GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND ?? 'ssh -o BatchMode=yes -o ConnectTimeout=10' },
})).stdout;

export const isWorkflowRef = (ref: string) => /^[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9._-]+)+$/.test(ref) && !ref.includes('..');

/** Read this workflow from `ref` (for example `origin/main`); null goes back to the file on disk. */
export function registerWorkflowRef(workflowPath: string, ref: string | null): void {
  const key = path.resolve(workflowPath);
  if (ref) refs.set(key, ref); else refs.delete(key);
}

export const workflowRefFor = (workflowPath: string) => refs.get(path.resolve(workflowPath)) ?? null;

/** Only the orchestrator fetches; the dashboard and the bridge read whatever it last fetched. */
export function enableWorkflowRefFetch(enabled = true): void {
  fetchEnabled = enabled;
}

async function fetchRef(dir: string, ref: string, now: number): Promise<void> {
  const slash = ref.indexOf('/');
  const remote = ref.slice(0, slash), branch = ref.slice(slash + 1);
  const key = `${dir}\0${ref}`;
  if (now - (lastFetch.get(key) ?? 0) < FETCH_INTERVAL_MS) return;
  lastFetch.set(key, now);
  // Touches the remote-tracking ref only: never the working tree, the index or the checked-out branch.
  await git(dir, ['fetch', '--quiet', '--no-tags', remote, `+refs/heads/${branch}:refs/remotes/${remote}/${branch}`], 30_000).catch(() => {});
}

export async function readWorkflowText(workflowPath: string, now = Date.now()): Promise<string> {
  const resolved = path.resolve(workflowPath);
  const ref = refs.get(resolved);
  if (!ref) return fs.readFile(resolved, 'utf8');
  const dir = path.dirname(resolved);
  if (fetchEnabled) await fetchRef(dir, ref, now);
  try {
    const text = await git(dir, ['show', `${ref}:./${path.basename(resolved)}`], 15_000);
    warned.delete(resolved);
    return text;
  } catch {
    // No such ref or file there yet (a new repository, an unpushed workflow): the file on disk still works.
    if (!warned.has(resolved)) {
      warned.add(resolved);
      log('warn', 'workflow_ref_unavailable', { event: 'workflow_ref_unavailable', workflow: resolved, ref, fallback: 'file' });
    }
    return fs.readFile(resolved, 'utf8');
  }
}

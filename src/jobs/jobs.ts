import fs from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

import type { ScheduledLoopConfig, WorkflowConfig } from '../workflow/types.js';

/**
 * One-off background jobs: work that needs a repository checkout and an agent but no GitHub issue
 * (reproduce a bug, test something, investigate). Each job runs once through the scheduled-loop
 * machinery, so it gets the same workspace, retries, Telegram questions and resume behaviour.
 */
export interface JobRecord {
  id: string;
  title: string;
  prompt: string;
  provider: string | null;
  created_at: string;
  source: string;
  cancelled_at?: string | null;
}

const JOB_ID = /^job-[a-f0-9]{8}$/;
/** A job never comes due a second time; only a user reply (resume) runs it again. */
export const JOB_INTERVAL_MS = Number.MAX_SAFE_INTEGER;
export const JOB_RETENTION_MS = 7 * 24 * 60 * 60_000;

export const isJobId = (id: string | null | undefined): id is string => typeof id === 'string' && JOB_ID.test(id);
export const jobsDirectory = (config: Pick<WorkflowConfig, 'workspace'>) => path.join(config.workspace.root, '.symphony', 'jobs');
export const wakeFile = (workspaceRoot: string) => path.join(workspaceRoot, '.symphony', 'jobs', '.wake');

async function writeAtomic(file: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  await fs.writeFile(temporary, content, { mode: 0o600 });
  await fs.rename(temporary, file);
}

function parseJob(raw: string): JobRecord | null {
  try {
    const job = JSON.parse(raw) as JobRecord;
    if (!isJobId(job.id) || typeof job.prompt !== 'string' || !job.prompt.trim() || typeof job.title !== 'string' ||
        (job.provider !== null && typeof job.provider !== 'string') || !Number.isFinite(Date.parse(job.created_at))) return null;
    return job;
  } catch {
    return null;
  }
}

export async function createJob(
  config: Pick<WorkflowConfig, 'workspace' | 'agents'>,
  input: { prompt: string; title?: string; provider?: string | null; source?: string },
): Promise<JobRecord> {
  const prompt = input.prompt.trim();
  if (!prompt) throw new Error('A job needs a prompt');
  const provider = input.provider?.trim() || null;
  if (provider && !config.agents.providers[provider]) {
    throw new Error(`Unknown agent provider "${provider}". Configured: ${Object.keys(config.agents.providers).join(', ')}`);
  }
  const job: JobRecord = {
    id: `job-${randomBytes(4).toString('hex')}`,
    title: (input.title?.trim() || prompt.split('\n')[0]!).slice(0, 120),
    prompt,
    provider,
    created_at: new Date().toISOString(),
    source: input.source ?? 'cli',
    cancelled_at: null,
  };
  await writeAtomic(path.join(jobsDirectory(config), `${job.id}.json`), `${JSON.stringify(job, null, 2)}\n`);
  await requestWake(config.workspace.root);
  return job;
}

export async function listJobs(config: Pick<WorkflowConfig, 'workspace'>): Promise<JobRecord[]> {
  const dir = jobsDirectory(config);
  const names = await fs.readdir(dir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [] as string[];
    throw error;
  });
  const jobs = await Promise.all(names.filter((name) => /^job-[a-f0-9]{8}\.json$/.test(name)).map(async (name) =>
    parseJob(await fs.readFile(path.join(dir, name), 'utf8').catch(() => ''))));
  return jobs.filter((job): job is JobRecord => job !== null).sort((a, b) => a.created_at.localeCompare(b.created_at));
}

export async function readJob(config: Pick<WorkflowConfig, 'workspace'>, id: string): Promise<JobRecord | null> {
  if (!isJobId(id)) return null;
  return parseJob(await fs.readFile(path.join(jobsDirectory(config), `${id}.json`), 'utf8').catch(() => ''));
}

export async function cancelJob(config: Pick<WorkflowConfig, 'workspace'>, id: string): Promise<boolean> {
  const job = await readJob(config, id);
  if (!job) return false;
  if (!job.cancelled_at) {
    await writeAtomic(path.join(jobsDirectory(config), `${id}.json`), `${JSON.stringify({ ...job, cancelled_at: new Date().toISOString() }, null, 2)}\n`);
  }
  await requestWake(config.workspace.root);
  return true;
}

export async function removeJobRecord(config: Pick<WorkflowConfig, 'workspace'>, id: string): Promise<void> {
  if (!isJobId(id)) return;
  await fs.rm(path.join(jobsDirectory(config), `${id}.json`), { force: true });
}

export function jobLoop(job: JobRecord): ScheduledLoopConfig {
  return { id: job.id, enabled: !job.cancelled_at, interval_ms: JOB_INTERVAL_MS, prompt: job.prompt, provider: job.provider };
}

/** The workflow's scheduled loops plus every recorded job, so loop state, resume and dispatch see jobs too. */
export async function withJobLoops<T extends Pick<WorkflowConfig, 'workspace' | 'loops'>>(config: T): Promise<T> {
  const jobs = await listJobs(config).catch(() => []);
  if (!jobs.length) return config;
  const known = new Set(config.loops.map((loop) => loop.id));
  return { ...config, loops: [...config.loops, ...jobs.filter((job) => !known.has(job.id)).map(jobLoop)] };
}

/** Ask a sleeping orchestrator to tick now instead of waiting for the next poll. */
export async function requestWake(workspaceRoot: string): Promise<void> {
  const file = wakeFile(workspaceRoot);
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await fs.writeFile(file, new Date().toISOString(), { mode: 0o600 });
}

/** Returns true (and clears the request) when any of the workspace roots asked for a wake. */
export async function consumeWake(workspaceRoots: string[]): Promise<boolean> {
  let woke = false;
  for (const root of workspaceRoots) {
    try {
      await fs.unlink(wakeFile(root));
      woke = true;
    } catch {
      // No wake request for this root.
    }
  }
  return woke;
}

/** Sleep for `ms`, returning early when a wake is requested or `stopped()` turns true. */
export async function sleepUnlessWoken(ms: number, workspaceRoots: () => string[], stopped: () => boolean, pollMs = 3_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!stopped() && Date.now() < deadline) {
    if (await consumeWake(workspaceRoots())) return;
    await new Promise((resolve) => setTimeout(resolve, Math.min(pollMs, Math.max(0, deadline - Date.now()))));
  }
}

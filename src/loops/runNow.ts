import fs from 'node:fs/promises';
import path from 'node:path';

import { isJobId, requestWake } from '../jobs/jobs.js';
import type { ScheduledLoopConfig, WorkflowConfig } from '../workflow/types.js';
import { readLoopState } from './state.js';

/**
 * A manual trigger for a scheduled loop: a marker file the orchestrator consumes when it starts the
 * run. It bypasses the interval and the `enabled` switch once, and leaves the schedule as it was.
 */
export const runNowFile = (config: Pick<WorkflowConfig, 'workspace'>, id: string) =>
  path.join(config.workspace.root, '.symphony', `loop-run-now-${id}`);

export const runNowRequested = (config: Pick<WorkflowConfig, 'workspace'>, id: string) =>
  fs.lstat(runNowFile(config, id)).then(() => true, () => false);

export const clearRunNow = (config: Pick<WorkflowConfig, 'workspace'>, id: string) =>
  fs.unlink(runNowFile(config, id)).catch(() => {});

export type RunNowResult = 'requested' | 'already_requested' | 'running' | 'paused' | 'failed' | 'unknown';

/** Records the request and wakes the orchestrator. Loops that are busy or waiting on a person are left alone. */
export async function requestLoopRun(config: WorkflowConfig, id: string): Promise<RunNowResult> {
  if (isJobId(id) || !config.loops.some((loop) => loop.id === id)) return 'unknown';
  const state = await readLoopState(config, id);
  if (state && ['preparing', 'agent-running', 'finalizing', 'retry-wait'].includes(state.status)) return 'running';
  if (state?.status === 'paused') return 'paused';
  if (state?.status === 'failed') return 'failed';
  const file = runNowFile(config, id);
  const existed = await runNowRequested(config, id);
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await fs.writeFile(file, new Date().toISOString(), { mode: 0o600 });
  await requestWake(config.workspace.root);
  return existed ? 'already_requested' : 'requested';
}

/** One line for the dashboard and the CLI. */
export function runNowMessage(result: RunNowResult, id: string): string {
  switch (result) {
    case 'requested': return `${id} is queued to run now. It starts as soon as an agent is free.`;
    case 'already_requested': return `${id} was already queued to run now. It starts as soon as an agent is free.`;
    case 'running': return `${id} is already running or about to retry. Nothing was changed.`;
    case 'paused': return `${id} is waiting for your answer. Reply to it instead of starting a new run.`;
    case 'failed': return `${id} stopped after a failure. Use Run loop again on its card instead of starting a new run.`;
    case 'unknown': return `There is no scheduled loop called ${id}.`;
  }
}

/** What a loop does, for people: its own description, else the first sentence of its prompt. */
export function loopDescription(loop: Pick<ScheduledLoopConfig, 'description' | 'prompt'>, limit = 180): string {
  // A written description is shown whole; only the prompt fallback is cut to a line.
  const written = (loop.description ?? '').replace(/\s+/g, ' ').trim();
  if (written) return written;
  const prompt = loop.prompt.replace(/\s+/g, ' ').trim();
  const text = prompt.match(/^.*?[.!?](?=\s|$)/)?.[0] ?? prompt;
  return text.length > limit ? `${text.slice(0, limit - 1).trimEnd()}…` : text;
}

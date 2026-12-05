import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import type { AttentionItem, TaskKey } from '../dashboardTypes.js';

/**
 * Tasks the user has just acted on from the dashboard. Run state still says "paused, waiting" until
 * the orchestrator's next poll (and a closed issue until the GitHub cache refreshes), so without this
 * an answered question keeps sitting under "Needs you". An entry hides the task's inbox items until
 * it expires or the task changes again (a new question, a new failure), whichever comes first.
 */

export interface HandledEntry {
  /** When the user acted. Items that changed after this are new and show again. */
  at: string;
  /** After this the item shows again even if nothing changed, so a lost requeue cannot stay hidden. */
  until: string;
}

export type HandledItems = Record<TaskKey, HandledEntry>;

/** A requeue is picked up at the next poll; if it is not, the item comes back after this. */
export const HANDLED_REQUEUE_MS = 30 * 60_000;
/** A closed issue never changes run state by itself; the GitHub cache marks it closed well within this. */
export const HANDLED_CLOSED_MS = 24 * 60 * 60_000;

/** Next to the server config (or workflow), like the attention store. */
export function handledItemsFileFor(configOrWorkflowPath: string): string {
  return path.join(path.dirname(path.resolve(configOrWorkflowPath)), '.symphony', 'dashboard-handled.json');
}

export async function readHandledItems(file: string, now = new Date()): Promise<HandledItems> {
  let value: unknown;
  try {
    value = JSON.parse(await fs.readFile(file, 'utf8'));
  } catch {
    return {};
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {};
  const items: HandledItems = {};
  for (const [key, entry] of Object.entries(value as Record<string, Partial<HandledEntry> | null>)) {
    if (entry && typeof entry.at === 'string' && typeof entry.until === 'string' && Date.parse(entry.until) > now.getTime()) {
      items[key] = { at: entry.at, until: entry.until };
    }
  }
  return items;
}

/** Records that the user acted on a task; expired entries are dropped on the way. */
export async function markHandled(file: string, taskKey: TaskKey, ttlMs: number, now = new Date()): Promise<void> {
  const items = await readHandledItems(file, now);
  items[taskKey] = { at: now.toISOString(), until: new Date(now.getTime() + ttlMs).toISOString() };
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, JSON.stringify(items, null, 2), { mode: 0o600 });
    await fs.rename(temporary, file);
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

/**
 * Drops the items the user already dealt with. Only things a person answers are hidden; system
 * notices about the same task (a stalled run, a kept workspace) stay, and so does anything that
 * changed after the user acted.
 */
export function withoutHandled(items: AttentionItem[], handled: HandledItems): AttentionItem[] {
  return items.filter((item) => {
    const entry = item.task_key ? handled[item.task_key] : undefined;
    if (!entry || item.kind === 'system' || item.kind === 'attention') return true;
    return item.since !== null && Date.parse(item.since) > Date.parse(entry.at);
  });
}

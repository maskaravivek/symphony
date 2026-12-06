import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

import { listAttention, readAttention, resolveAttention } from '../attention/attention.js';
import { reminderIssueNumber } from '../attention/closedIssues.js';
import type { ActionResult, AttentionActionRequest, TaskActionRequest } from '../status/dashboardTypes.js';
import type { BridgeBackend, BridgeTask } from '../telegram/bridge.js';
import { requiredAction } from '../telegram/notifications.js';
import { HANDLED_CLOSED_MS, HANDLED_REQUEUE_MS, markHandled } from '../status/dashboard/handledItems.js';

/**
 * Write actions behind `POST /api/actions/*`. They reuse the Telegram bridge's backend
 * (`createBridgeBackend`): text only ever reaches GitHub (or a loop's local input record) through
 * `backend.comment`, and `backend.resume` rechecks run state and labels before requeueing.
 */

export const MAX_ACTION_TEXT_CHARS = 8000;

/** The part of the bridge backend the dashboard uses. Tests inject a fake. */
export type DashboardActionBackend = Pick<BridgeBackend, 'tasks' | 'comment' | 'resume' | 'awaitingHuman' | 'closeIssue' | 'queueIssue' | 'runLoopNow'>;

export class DashboardActionError extends Error {
  constructor(readonly status: 400 | 404 | 409, message: string) {
    super(message);
  }
}

export interface DashboardActionsOptions {
  /** Returns the backend; called on every action, so it should cache (the server does). */
  backend: () => Promise<DashboardActionBackend>;
  /** The shared attention store (`attentionDirFor(config ?? workflow)`). */
  attentionDir: string;
  /** Called after an action changed something, with the dashboard repo id when known. */
  onChange?: (repoId: string | null) => void;
  /**
   * Where replies sent while the agent was mid-run wait until that run ends (see `flushPending`).
   * Without it a reply to a running task is refused.
   */
  pendingFile?: string;
  /** Records tasks the user acted on, so the overview stops listing them at once (see `handledItems.ts`). */
  handledFile?: string;
}

export interface DashboardActions {
  task(body: unknown): Promise<ActionResult>;
  attention(body: unknown): Promise<ActionResult>;
  /**
   * Requeues tasks whose run has ended since a reply was saved for them, as the Telegram bridge does.
   * Returns how many replies are still waiting. Cheap when nothing is waiting: the backend is not touched.
   */
  flushPending(): Promise<number>;
}

/** Bridge task key → the saved comment a later run has to pick up. */
type PendingReplies = Record<string, { comment_id: number; queued_at: string }>;

async function readPending(file: string): Promise<PendingReplies> {
  try {
    const value: unknown = JSON.parse(await fs.readFile(file, 'utf8'));
    if (!isRecord(value)) return {};
    const pending: PendingReplies = {};
    for (const [key, entry] of Object.entries(value)) {
      if (isRecord(entry) && Number.isSafeInteger(entry.comment_id) && typeof entry.queued_at === 'string') {
        pending[key] = { comment_id: entry.comment_id as number, queued_at: entry.queued_at };
      }
    }
    return pending;
  } catch {
    return {};
  }
}

async function writePending(file: string, pending: PendingReplies): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, JSON.stringify(pending, null, 2), { mode: 0o600 });
    await fs.rename(temporary, file);
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

/** Same set as the bridge's `busy()`: a run is in progress or about to retry on its own. */
function busy(task: BridgeTask): boolean {
  return ['preparing', 'agent-running', 'finalizing', 'retry-wait'].includes(task.state.status);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

interface ParsedTaskKey {
  repoId: string;
  bridgeKey: string;
}

/** `<repo_id>/<issue_number>` → `<repo_id>#<n>`; `<repo_id>/loop/<loop_id>` → `<repo_id>#loop:<id>`. */
export function bridgeTaskKey(taskKey: string): ParsedTaskKey | null {
  const loop = /^(.+)\/loop\/([^/]+)$/.exec(taskKey);
  if (loop) return { repoId: loop[1]!, bridgeKey: `${loop[1]}#loop:${loop[2]}` };
  const issue = /^(.+)\/([1-9]\d*)$/.exec(taskKey);
  if (issue) return { repoId: issue[1]!, bridgeKey: `${issue[1]}#${issue[2]}` };
  return null;
}

/** The dashboard repo id for a bridge key, for the change-stream nudge. */
function repoOfBridgeKey(key: string): string | null {
  const index = key.lastIndexOf('#');
  return index > 0 ? key.slice(0, index) : null;
}

/** The GitHub issue an attention item is about: `source.ref` is `<repo_id>#<n>` and `source.url` an issue URL. */
export function attentionIssue(item: { source: { repo_id?: string | null; ref?: string | null; url?: string | null } }): { repoId: string; number: number } | null {
  const ref = /^(.+)#([1-9]\d*)$/.exec(item.source.ref ?? '');
  if (!ref || !/\/issues\/\d+\/?$/.test(item.source.url ?? '')) return null;
  const repoId = item.source.repo_id ?? ref[1]!;
  return repoId === ref[1] ? { repoId, number: Number(ref[2]) } : null;
}

function parseText(raw: unknown, required: boolean): string | null {
  if (raw === undefined || raw === null) {
    if (required) throw new DashboardActionError(400, 'text is required for a reply');
    return null;
  }
  if (typeof raw !== 'string') throw new DashboardActionError(400, 'text must be a string');
  const text = raw.trim();
  if (text.length > MAX_ACTION_TEXT_CHARS) throw new DashboardActionError(400, `text must be at most ${MAX_ACTION_TEXT_CHARS} characters`);
  if (!text) {
    if (required) throw new DashboardActionError(400, 'text is required for a reply');
    return null;
  }
  return text;
}

export function parseTaskActionRequest(body: unknown): { task_key: string; action: TaskActionRequest['action']; text: string | null } {
  if (!isRecord(body)) throw new DashboardActionError(400, 'request body must be a JSON object');
  const { task_key: taskKey, action } = body;
  if (typeof taskKey !== 'string' || !taskKey || taskKey.length > 300) throw new DashboardActionError(400, 'task_key must be a non-empty string');
  if (action !== 'reply' && action !== 'approve_plan' && action !== 'retry' && action !== 'close_issue' && action !== 'run_loop') {
    throw new DashboardActionError(400, 'action must be one of reply, approve_plan, retry, close_issue, run_loop');
  }
  return { task_key: taskKey, action, text: parseText(body.text, action === 'reply') };
}

export function parseAttentionActionRequest(body: unknown): AttentionActionRequest {
  if (!isRecord(body)) throw new DashboardActionError(400, 'request body must be a JSON object');
  const { id, action } = body;
  if (typeof id !== 'string' || !id.trim() || id.length > 300) throw new DashboardActionError(400, 'id must be a non-empty string');
  if (action !== 'resolve' && action !== 'retry' && action !== 'queue' && action !== 'close_issue') {
    throw new DashboardActionError(400, 'action must be one of resolve, retry, queue, close_issue');
  }
  return { id, action };
}

function label(task: BridgeTask): string {
  if (task.state.loop_id) return `loop ${task.state.loop_id}`;
  return task.state.issue_identifier || `#${task.state.issue_number}`;
}

function notResumedReason(task: BridgeTask): string {
  return task.state.loop_id
    ? 'this scheduled loop could not resume; check that it is enabled and still waiting for input'
    : 'it could not be requeued and needs manual attention (for example, it is closed, blocked, or an interactive handoff)';
}

function taskMessage(task: BridgeTask, action: TaskActionRequest['action'], posted: boolean, resumed: boolean): string {
  const where = task.state.loop_id ? 'saved locally' : 'posted on GitHub';
  const name = label(task);
  if (resumed) {
    switch (action) {
      case 'reply':
        return `Answer ${where} for ${name}. The agent will resume at the next poll.`;
      case 'approve_plan':
        return `Plan approved for ${name}. Implementation will start at the next poll.`;
      case 'retry':
        return `${posted ? `Hint ${where}; ` : ''}${name} is queued to run again at the next poll.`;
    }
  }
  const what = action === 'reply' ? 'Answer' : action === 'approve_plan' ? 'Approval' : 'Hint';
  return posted
    ? `${what} ${where} for ${name}, but ${notResumedReason(task)}.`
    : `Nothing was changed for ${name}: ${notResumedReason(task)}.`;
}

export function createDashboardActions(options: DashboardActionsOptions): DashboardActions {
  // Double clicks and parallel tabs must not post the same answer twice or race the label changes.
  const inFlight = new Set<string>();

  async function exclusive<T>(key: string, run: () => Promise<T>): Promise<T> {
    if (inFlight.has(key)) throw new DashboardActionError(409, 'Another action on this item is still in progress. Try again in a moment.');
    inFlight.add(key);
    try {
      return await run();
    } finally {
      inFlight.delete(key);
    }
  }

  /** Best effort: failing to record it only means the item lingers until the next poll. */
  async function handled(taskKey: string, ttlMs: number): Promise<void> {
    if (options.handledFile) await markHandled(options.handledFile, taskKey, ttlMs).catch(() => {});
  }

  async function findTask(backend: DashboardActionBackend, bridgeKey: string): Promise<BridgeTask | undefined> {
    return (await backend.tasks()).find((entry) => entry.key === bridgeKey);
  }

  // One writer at a time for the pending file, so a reply and a flush cannot lose each other's change.
  let pendingWrites: Promise<unknown> = Promise.resolve();
  function updatePending(change: (pending: PendingReplies) => void): Promise<void> {
    const file = options.pendingFile!;
    const next = pendingWrites.then(async () => {
      const pending = await readPending(file);
      change(pending);
      await writePending(file, pending);
    });
    pendingWrites = next.catch(() => {});
    return next;
  }

  async function flushPending(): Promise<number> {
    if (!options.pendingFile) return 0;
    await pendingWrites;
    const waiting = await readPending(options.pendingFile);
    if (!Object.keys(waiting).length) return 0;
    const backend = await options.backend();
    const tasks = await backend.tasks();
    let left = 0;
    for (const [key, entry] of Object.entries(waiting)) {
      const current = tasks.find((candidate) => candidate.key === key);
      if (current && busy(current)) {
        left += 1;
        continue;
      }
      // The run context cursor proves whether a later run already consumed this comment.
      if (current && (current.state.last_seen_comment_id ?? 0) < entry.comment_id && !inFlight.has(`task:${key}`)) {
        await backend.resume(current);
      }
      await updatePending((pending) => {
        if (pending[key]?.comment_id === entry.comment_id) delete pending[key];
      });
      options.onChange?.(repoOfBridgeKey(key));
    }
    return left;
  }

  async function task(body: unknown): Promise<ActionResult> {
    const request = parseTaskActionRequest(body);
    const parsed = bridgeTaskKey(request.task_key);
    if (!parsed) throw new DashboardActionError(404, 'Task not found.');
    return exclusive(`task:${parsed.bridgeKey}`, async () => {
      const backend = await options.backend();
      if (request.action === 'run_loop') {
        // A loop that has never run has no task yet, so this goes by its id alone.
        const loopId = /#loop:(.+)$/.exec(parsed.bridgeKey)?.[1];
        if (!loopId) throw new DashboardActionError(409, 'Only a scheduled loop can be run this way.');
        if (!backend.runLoopNow) throw new DashboardActionError(409, 'Starting loops is not available here.');
        const outcome = await backend.runLoopNow(parsed.repoId, loopId);
        if (!outcome.ok) throw new DashboardActionError(409, outcome.message);
        options.onChange?.(parsed.repoId);
        return { ok: true, resumed: true, message: outcome.message };
      }
      const task = await findTask(backend, parsed.bridgeKey);
      if (!task) throw new DashboardActionError(404, 'Task not found.');
      if (request.action === 'close_issue') {
        const number = task.state.issue_number;
        if (task.state.loop_id || number === null) throw new DashboardActionError(409, 'There is no GitHub issue to close for this item.');
        if (busy(task)) throw new DashboardActionError(409, 'The agent is running on this task right now. Close it when the run has finished.');
        if (!backend.closeIssue) throw new DashboardActionError(409, 'Closing issues is not available here.');
        if (request.text !== null) {
          await backend.comment(task, `<!-- symphony-dashboard:${randomUUID()} -->`, `Closed from the Symphony dashboard:\n\n${request.text}`);
        }
        if (!(await backend.closeIssue(parsed.repoId, number))) {
          throw new DashboardActionError(409, `${label(task)} is not an open issue any more. Refresh to see its current state.`);
        }
        await handled(request.task_key, HANDLED_CLOSED_MS);
        options.onChange?.(parsed.repoId);
        return { ok: true, resumed: false, message: `${label(task)} is closed on GitHub. Nothing was requeued.` };
      }
      // Mid-run, like the bridge: save the text now and requeue once this run has ended. The running
      // agent has not seen it; `flushPending` checks whether a later run picked it up by itself.
      if (busy(task)) {
        if (request.action === 'approve_plan') throw new DashboardActionError(409, 'This task is not waiting for plan approval.');
        if (request.text === null || !options.pendingFile) {
          throw new DashboardActionError(409, 'The agent is running on this task right now. Try again when the run has finished.');
        }
        const marker = `<!-- symphony-dashboard:${randomUUID()} -->`;
        const commentId = await backend.comment(task, marker, `User instruction received through the Symphony dashboard:\n\n${request.text}`);
        await updatePending((pending) => { pending[task.key] = { comment_id: commentId, queued_at: new Date().toISOString() }; });
        options.onChange?.(parsed.repoId);
        return {
          ok: true,
          resumed: false,
          queued: true,
          message: `${task.state.loop_id ? 'Saved locally' : 'Saved on GitHub'} for ${label(task)}. The agent is mid-run and has not seen it yet; it will be queued again when this run finishes.`,
        };
      }
      // Same handoff rules as a Telegram reply to a handoff message.
      const handoff = requiredAction(task)?.handoff === true;
      if (handoff && (await backend.awaitingHuman?.(task)) === false) {
        throw new DashboardActionError(409, 'This task is no longer waiting for your input. Refresh to see its current state.');
      }
      const planning = handoff && task.state.agent_mode === 'planning';
      if (request.action === 'approve_plan' && !planning) {
        throw new DashboardActionError(409, 'This task is not waiting for plan approval.');
      }
      const approvePlan = request.action === 'approve_plan' || (planning && request.action === 'reply' && /^implement$/i.test(request.text ?? ''));

      let posted = false;
      if (request.text !== null) {
        const marker = `<!-- symphony-dashboard:${randomUUID()} -->`;
        const prefix = request.action === 'retry'
          ? 'Retry hint received through the Symphony dashboard:'
          : 'User instruction received through the Symphony dashboard:';
        await backend.comment(task, marker, `${prefix}\n\n${request.text}`);
        posted = true;
      }
      const resumed = await backend.resume(task, { handoff, approvePlan });
      // Not requeued means it still needs the user, so it stays in the inbox.
      if (resumed) await handled(request.task_key, HANDLED_REQUEUE_MS);
      options.onChange?.(parsed.repoId);
      return { ok: true, resumed, message: taskMessage(task, request.action, posted, resumed) };
    });
  }

  async function attention(body: unknown): Promise<ActionResult> {
    const request = parseAttentionActionRequest(body);
    return exclusive(`attention:${request.id}`, async () => {
      const item = await readAttention(options.attentionDir, request.id);
      if (!item) throw new DashboardActionError(404, 'Attention item not found.');
      if (request.action === 'resolve') {
        if (item.status === 'resolved') return { ok: true, resumed: false, message: 'This reminder was already dismissed.' };
        await resolveAttention(options.attentionDir, item.id, 'closed by the user on the dashboard');
        options.onChange?.(item.source.repo_id ?? null);
        return { ok: true, resumed: false, message: 'Reminder dismissed. Nothing was changed on GitHub.' };
      }
      if (request.action === 'queue' || request.action === 'close_issue') {
        const issue = attentionIssue(item);
        if (!issue) throw new DashboardActionError(409, 'This item is not about a GitHub issue.');
        const backend = await options.backend();
        const run = request.action === 'queue' ? backend.queueIssue : backend.closeIssue;
        if (!run) throw new DashboardActionError(409, 'That action is not available here.');
        const name = `${issue.repoId}#${issue.number}`;
        if (!(await run.call(backend, issue.repoId, issue.number))) {
          throw new DashboardActionError(409, request.action === 'queue'
            ? `${name} could not be queued: it is closed, blocked or already running. Open it on GitHub to check.`
            : `${name} is not an open issue any more. Dismiss this reminder instead.`);
        }
        if (item.status === 'open') {
          await resolveAttention(options.attentionDir, item.id, request.action === 'queue' ? 'queued for an agent from the dashboard' : 'issue closed from the dashboard');
        }
        if (request.action === 'close_issue') {
          // Every card about the closed issue goes at once: the task's own (until GitHub data
          // refreshes, its labels still say it waits on the user) and other reminders about it.
          await handled(`${issue.repoId}/${issue.number}`, HANDLED_CLOSED_MS);
          for (const other of await listAttention(options.attentionDir).catch(() => [])) {
            if (other.id === item.id || other.status !== 'open') continue;
            const same = attentionIssue(other);
            const about = same ? (same.repoId === issue.repoId ? same.number : null) : reminderIssueNumber(other, issue.repoId);
            if (about === issue.number) await resolveAttention(options.attentionDir, other.id, 'issue closed from the dashboard');
          }
        }
        options.onChange?.(issue.repoId);
        return {
          ok: true,
          resumed: request.action === 'queue',
          message: request.action === 'queue'
            ? `${name} is queued for an agent; it starts at the next poll. This reminder is dismissed.`
            : `${name} is closed on GitHub. This reminder is dismissed.`,
        };
      }
      const taskKey = item.source.task_key;
      if (!taskKey) throw new DashboardActionError(409, 'There is nothing to rerun for this item. Close it once you have handled it.');
      const backend = await options.backend();
      const task = await findTask(backend, taskKey);
      if (!task) throw new DashboardActionError(404, 'The run behind this item could not be found any more.');
      if (await backend.resume(task)) {
        await resolveAttention(options.attentionDir, item.id, 'rerun requested by the user on the dashboard');
        const dashboardKey = taskKey.replace(/#loop:/, '/loop/').replace(/#(\d+)$/, '/$1');
        await handled(dashboardKey, HANDLED_REQUEUE_MS);
        options.onChange?.(repoOfBridgeKey(taskKey));
        return { ok: true, resumed: true, message: `${label(task)} is queued to run again; this item is closed.` };
      }
      return { ok: true, resumed: false, message: 'It could not be restarted. Check that it is still enabled, then try again.' };
    });
  }

  return { task, attention, flushPending };
}

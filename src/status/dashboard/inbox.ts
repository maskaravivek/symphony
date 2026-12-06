/**
 * Inbox enrichment for the overview's attention list: what kind of thing each item is, what the
 * dashboard may do about it, the agent's own question and its last message, plus items from the
 * shared attention store and today's counts.
 *
 * The overview is rebuilt on every request, so last-message files are read only for the items that
 * show them, at most MAX_MESSAGE_READS per build, and parsed results are cached by mtime and size.
 */
import path from 'node:path';

import { listAttention, attentionDirFor, type AttentionItem as StoreAttentionItem } from '../../attention/attention.js';
import { leadingContinuationBytes, readBytes, resolveArtifactFile, type ArtifactAccess } from '../../dashboard/artifacts.js';
import { parsePauseRequest } from '../../orchestrator/pauseProtocol.js';
import type { AttentionItem, HealthLevel, InboxAction, InboxKind, InboxQuestion, LoopSummary, TaskKey, TaskSummary, TodayStats } from '../dashboardTypes.js';
import type { RunState } from '../runState.js';
import { EpisodeReader } from './episodeReader.js';
import { taskKeyForIssue, taskKeyForLoop, type RepoLocalState } from './localState.js';
import type { DashboardSources } from './sources.js';

export const CONTEXT_MAX_CHARS = 2000;
/** Last-message files read per overview build; later items get `context: null`. */
export const MAX_MESSAGE_READS = 20;
/** Whole files up to this size are read; larger ones only their tail. */
const MESSAGE_WHOLE_BYTES = 256 * 1024;
const MESSAGE_TAIL_BYTES = 64 * 1024;
const MESSAGE_CACHE_LIMIT = 200;
const TODAY_CACHE_MS = 30_000;

const CONTEXT_KINDS = new Set<InboxKind>(['question', 'plan_approval', 'grooming_decision', 'code_review', 'failed']);
/** Labels that make `createBridgeBackend().resume()` refuse to requeue an issue. */
const RESUME_BLOCKING_LABELS = ['interactive', 'blocked', 'wontfix', 'agent-running'];
/** Labels `resume()` removes, so an ignored label among them does not block it. */
const RESUME_REMOVABLE_LABELS = ['needs-info', 'ready-for-human', 'symphony-failed'];

// ---------------------------------------------------------------------------
// Kind and actions
// ---------------------------------------------------------------------------

export interface InboxSubject {
  task: TaskSummary | null;
  /** The task's displayed (preferred) run state, as read from disk. */
  run: RunState | null;
  loop: LoopSummary | null;
  loopRun: RunState | null;
  ignoredLabels: string[];
}

/**
 * Mirrors the guards in `createBridgeBackend().resume()` that can be checked locally: the run must be
 * completed, failed, or paused for needs-info, and the issue must not carry a label that stops it.
 * The live issue state is only known to GitHub, so this says "plausible", not "certain".
 */
export function taskResumable(task: TaskSummary | null, run: RunState | null, ignoredLabels: string[] = []): boolean {
  if (!task || !run || task.kind === 'loop' || task.kind === 'epic' || task.issue_number === null) return false;
  const status = task.status;
  const statusOk = status === 'completed' || status === 'failed' || (status === 'paused' && task.pause_reason === 'needs-info');
  if (!statusOk) return false;
  if (task.labels.some((label) => RESUME_BLOCKING_LABELS.includes(label))) return false;
  return !task.labels.some((label) => ignoredLabels.includes(label) && !RESUME_REMOVABLE_LABELS.includes(label));
}

/** `requestLoopResume` needs the loop's own run state in one of these statuses. */
function loopResumable(loop: LoopSummary | null, loopRun: RunState | null, statuses: string[]): boolean {
  return Boolean(loop?.enabled && loopRun && statuses.includes(loopRun.status));
}

function readyForHuman(task: TaskSummary, run: RunState | null): boolean {
  return task.labels.includes('ready-for-human') || run?.workflow_state?.trim().toLowerCase() === 'ready-for-human';
}

export function inboxKindAndActions(item: Pick<AttentionItem, 'reason' | 'pr_number'>, subject: InboxSubject): { kind: InboxKind; actions: InboxAction[] } {
  const { task, run, loop, loopRun, ignoredLabels } = subject;
  const reply = (): InboxAction[] => (taskResumable(task, run, ignoredLabels) ? ['reply'] : []);
  switch (item.reason) {
    case 'needs_info':
      return { kind: 'question', actions: reply() };
    case 'loop_question':
      return { kind: 'question', actions: loopResumable(loop, loopRun, ['paused']) ? ['reply'] : [] };
    case 'failed':
    case 'retry_exhausted':
      return { kind: 'failed', actions: taskResumable(task, run, ignoredLabels) ? ['retry'] : [] };
    case 'loop_failed':
      return { kind: 'failed', actions: loopResumable(loop, loopRun, ['failed']) ? ['retry'] : [] };
    case 'review_error':
      // The reviewer itself failed; requeueing the implementation with feedback does not fix that.
      return { kind: 'code_review', actions: [] };
    case 'ready_for_review':
    case 'review_blocked':
    case 'merge_blocked':
      return { kind: 'code_review', actions: reply() };
    case 'waiting_human': {
      if (!task) return { kind: 'handoff', actions: [] };
      if (task.status === 'paused') {
        // Lifecycle precedence makes needs-info its own reason; any other pause (interactive, a
        // decision) is handled on GitHub or in the terminal, and resume() refuses it.
        return task.pause_reason === 'needs-info' ? { kind: 'question', actions: reply() } : { kind: 'handoff', actions: [] };
      }
      if (task.status === 'completed' && readyForHuman(task, run)) {
        if (task.agent_mode === 'planning') return { kind: 'plan_approval', actions: taskResumable(task, run, ignoredLabels) ? ['approve_plan', 'reply'] : [] };
        if (task.agent_mode === 'grooming') return { kind: 'grooming_decision', actions: reply() };
        return { kind: 'code_review', actions: reply() };
      }
      const prNumber = item.pr_number ?? task.pr_number;
      return prNumber !== null ? { kind: 'code_review', actions: reply() } : { kind: 'handoff', actions: [] };
    }
    default:
      return { kind: 'system', actions: [] };
  }
}

// ---------------------------------------------------------------------------
// Last message: question and context
// ---------------------------------------------------------------------------

export interface MessageExcerpt {
  question: InboxQuestion | null;
  context: string | null;
}

/** Removes every SYMPHONY_PAUSE … END_SYMPHONY_PAUSE block (an unterminated one runs to the end). */
export function stripPauseBlock(text: string): string {
  let out = text.replace(/^[ \t]*SYMPHONY_PAUSE[ \t]*$[\s\S]*?(?:^[ \t]*END_SYMPHONY_PAUSE[ \t]*$|(?![\s\S]))/gm, '');
  // Attention blocks are machine-readable too and already show as their own inbox items.
  out = out.replace(/^[ \t]*SYMPHONY_ATTENTION[ \t]*$[\s\S]*?(?:^[ \t]*END_SYMPHONY_ATTENTION[ \t]*$|(?![\s\S]))/gm, '');
  // A block the agent fenced leaves an empty fence behind.
  out = out.replace(/```[\w-]*[ \t]*\n\s*```[ \t]*/g, '');
  return out.replace(/\n{3,}/g, '\n\n').trim();
}

/** Trims to at most `max` characters, preferring a paragraph or line break, and marks the cut. */
export function trimContext(text: string, max = CONTEXT_MAX_CHARS): string {
  if (text.length <= max) return text;
  const head = text.slice(0, max - 1);
  const breakAt = Math.max(head.lastIndexOf('\n\n'), head.lastIndexOf('\n'));
  const cut = breakAt >= max * 0.6 ? head.slice(0, breakAt) : head;
  return `${cut.trimEnd()}\n…`;
}

export function excerptFromMessage(text: string): MessageExcerpt {
  const pause = parsePauseRequest(text);
  const body = stripPauseBlock(text);
  return {
    question: pause ? { text: pause.question, options: pause.options, reason: pause.reason || null } : null,
    context: body ? trimContext(body) : null,
  };
}

const messageCache = new Map<string, { mtimeMs: number; size: number; excerpt: MessageExcerpt }>();

/** Reads and parses a run's last_message.md, confined to Symphony artifacts under the allowed roots. */
export async function readMessageExcerpt(access: ArtifactAccess, file: string | null | undefined): Promise<MessageExcerpt | null> {
  if (!file) return null;
  try {
    const resolved = await resolveArtifactFile({ ...access, symphonyArtifactsOnly: true }, file);
    const { size, mtimeMs } = resolved.stat;
    const cached = messageCache.get(resolved.realPath);
    if (cached && cached.mtimeMs === mtimeMs && cached.size === size) return cached.excerpt;
    let buffer: Buffer;
    if (size <= MESSAGE_WHOLE_BYTES) {
      buffer = await readBytes(resolved.realPath, 0, size);
    } else {
      const tail = await readBytes(resolved.realPath, size - MESSAGE_TAIL_BYTES, MESSAGE_TAIL_BYTES);
      buffer = tail.subarray(leadingContinuationBytes(tail));
    }
    const excerpt = excerptFromMessage(buffer.toString('utf8'));
    messageCache.delete(resolved.realPath);
    messageCache.set(resolved.realPath, { mtimeMs, size, excerpt });
    if (messageCache.size > MESSAGE_CACHE_LIMIT) messageCache.delete(messageCache.keys().next().value!);
    return excerpt;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Enrichment
// ---------------------------------------------------------------------------

function subjectIndex(locals: RepoLocalState[]): Map<TaskKey, InboxSubject> {
  const index = new Map<TaskKey, InboxSubject>();
  for (const local of locals) {
    const ignoredLabels = local.source.config?.tracker.ignored_labels ?? [];
    const loopsByKey = new Map(local.loops.map((loop) => [loop.task_key, loop]));
    for (const task of local.tasks) {
      const loop = task.kind === 'loop' ? (loopsByKey.get(task.task_key) ?? null) : null;
      index.set(task.task_key, {
        task,
        run: local.task_runs.get(task.task_key)?.[0] ?? null,
        loop,
        loopRun: loop ? (local.loop_runs.get(loop.loop_id) ?? null) : null,
        ignoredLabels,
      });
    }
  }
  return index;
}

const EMPTY_SUBJECT: InboxSubject = { task: null, run: null, loop: null, loopRun: null, ignoredLabels: [] };

/**
 * Fills the INBOX fields on the (already sorted) attention items in place. Items that already carry
 * a kind (attention store items) are left alone.
 */
export async function enrichAttention(items: AttentionItem[], locals: RepoLocalState[], access: ArtifactAccess): Promise<void> {
  const subjects = subjectIndex(locals);
  const reads: Array<Promise<void>> = [];
  for (const item of items) {
    if (item.kind) continue;
    const subject = (item.task_key ? subjects.get(item.task_key) : undefined) ?? EMPTY_SUBJECT;
    const { kind, actions } = inboxKindAndActions(item, subject);
    item.kind = kind;
    // Work done elsewhere: let the user close the issue instead of answering. Not for loops, pull
    // requests or a run in progress.
    const stopped = subject.task !== null && ['paused', 'completed', 'failed'].includes(subject.task.status);
    item.actions = CLOSABLE_KINDS.has(kind) && stopped && subject.task?.kind === 'issue' && item.issue_number !== null
      ? [...actions, 'close_issue']
      : actions;
    item.question = null;
    item.context = null;
    item.attention_id = null;
    item.required_action = null;
    item.telegram_notified_at = null;
    if (!CONTEXT_KINDS.has(kind) || reads.length >= MAX_MESSAGE_READS) continue;
    const file = item.reason === 'loop_question' || item.reason === 'loop_failed' ? subject.loopRun?.last_message_path : subject.run?.last_message_path;
    if (!file) continue;
    reads.push(
      readMessageExcerpt(access, file).then((excerpt) => {
        if (!excerpt) return;
        item.context = excerpt.context;
        if (kind === 'question') item.question = excerpt.question;
      }),
    );
  }
  await Promise.all(reads);
}

// ---------------------------------------------------------------------------
// Attention store
// ---------------------------------------------------------------------------

/** Bridge task key (`<repo>#<n>` / `<repo>#loop:<id>`) → dashboard task key (`<repo>/<n>` / `<repo>/loop/<id>`). */
export function dashboardTaskKey(bridgeKey: string | null | undefined): { task_key: TaskKey; repo_id: string; issue_number: number | null } | null {
  if (!bridgeKey) return null;
  const at = bridgeKey.lastIndexOf('#');
  if (at <= 0) return null;
  const repoId = bridgeKey.slice(0, at);
  const ref = bridgeKey.slice(at + 1);
  if (/^\d+$/.test(ref)) return { task_key: taskKeyForIssue(repoId, Number(ref)), repo_id: repoId, issue_number: Number(ref) };
  const loop = /^loop:(.+)$/.exec(ref);
  if (loop) return { task_key: taskKeyForLoop(repoId, loop[1]!), repo_id: repoId, issue_number: null };
  return null;
}

const STORE_LEVEL: Record<StoreAttentionItem['kind'], HealthLevel> = {
  connection: 'warn',
  permission: 'warn',
  decision: 'warn',
  deadline: 'warn',
  failure: 'bad',
  other: 'warn',
};

const CLOSABLE_KINDS = new Set<InboxKind>(['question', 'plan_approval', 'grooming_decision', 'failed']);

/** The store words its request for Telegram ("Reply to queue it…"); the dashboard has buttons instead. */
const TRIAGE_KEY = /^decision:triage:/;
const TRIAGE_ACTION = 'Decide what happens to this issue: queue it for an agent, close it, or dismiss this reminder and handle it on GitHub.';

export function attentionFromStore(entry: StoreAttentionItem): AttentionItem {
  const task = dashboardTaskKey(entry.source.task_key);
  const ref = /^(.+)#([1-9]\d*)$/.exec(entry.source.ref ?? '');
  const triage = TRIAGE_KEY.test(entry.key) && ref !== null && /\/issues\/\d+\/?$/.test(entry.source.url ?? '');
  const url = entry.source.url ?? null;
  const isPr = url !== null && /\/pull\/\d+\/?$/.test(url);
  const isIssue = url !== null && /\/issues\/\d+\/?$/.test(url);
  return {
    id: `attention:${entry.id}`,
    // There is no store-specific reason; the item waits on the user, so it reads as waiting_human.
    reason: 'waiting_human',
    level: STORE_LEVEL[entry.kind] ?? 'warn',
    repo_id: entry.source.repo_id ?? task?.repo_id ?? null,
    task_key: task?.task_key ?? null,
    title: entry.summary,
    detail: triage ? TRIAGE_ACTION : entry.action || null,
    // Items raised before they carried a task key still name their issue in `ref`.
    issue_number: task?.issue_number ?? (ref && (triage || entry.source.type === 'task') ? Number(ref[2]) : null),
    issue_url: isIssue ? url : null,
    pr_number: null,
    pr_url: isPr ? url : null,
    workspace_path: null,
    since: entry.first_seen,
    kind: 'attention',
    question: null,
    context: null,
    actions: triage ? ['queue', 'close_issue', 'resolve'] : task ? ['resolve', 'retry'] : ['resolve'],
    attention_id: entry.id,
    required_action: triage ? TRIAGE_ACTION : entry.action || null,
    telegram_notified_at: entry.notified_at,
  };
}

const ASKING_KINDS = new Set<InboxKind>(['question', 'plan_approval', 'grooming_decision']);
/** Cards that hand a task to the user without asking a question: a reminder's action is their next step. */
const HANDOFF_KINDS = new Set<InboxKind>(['code_review', 'handoff']);
/** A merge or review block is its own problem, so only a real handoff absorbs a reminder. */
const HANDOFF_REASONS = new Set<AttentionItem['reason']>(['waiting_human', 'ready_for_review']);

function covers(item: AttentionItem): boolean {
  if (!item.kind) return false;
  return ASKING_KINDS.has(item.kind) || (HANDOFF_KINDS.has(item.kind) && HANDOFF_REASONS.has(item.reason));
}

function subjectKeys(item: AttentionItem): string[] {
  const keys: string[] = [];
  if (item.task_key) keys.push(item.task_key);
  if (item.repo_id && item.issue_number !== null) keys.push(`${item.repo_id}#${item.issue_number}`);
  return keys;
}

/**
 * Drops store reminders about a task that already has its own card. An agent that pauses may also
 * write a SYMPHONY_ATTENTION block about the same blocker; its question already asks the user, so
 * the reminder would be a second card for one decision. A task handed to the user (a review or a
 * handoff) absorbs the reminder too, and takes the reminder's action as its required action, since
 * that is usually the concrete next step. Call after `enrichAttention` sets kinds.
 */
export function withoutCoveredReminders(items: AttentionItem[]): AttentionItem[] {
  const covering = new Map<string, AttentionItem>();
  for (const item of items) {
    if (!covers(item)) continue;
    for (const key of subjectKeys(item)) if (!covering.has(key)) covering.set(key, item);
  }
  if (covering.size === 0) return items;
  const out: AttentionItem[] = [];
  const folded = new Map<AttentionItem, AttentionItem>();
  for (const item of items) {
    const card = item.kind === 'attention' ? subjectKeys(item).map((key) => covering.get(key)).find(Boolean) : undefined;
    if (!card) {
      out.push(item);
      continue;
    }
    const action = item.required_action?.trim();
    if (card.kind && HANDOFF_KINDS.has(card.kind) && action && action !== TRIAGE_ACTION) {
      const target = folded.get(card) ?? { ...card };
      folded.set(card, target);
      if (!target.required_action) target.required_action = action;
      else if (!target.required_action.includes(action)) target.required_action = `${target.required_action} · ${action}`;
    }
  }
  return folded.size ? out.map((item) => folded.get(item) ?? item) : out;
}

export async function loadStoreAttention(sources: DashboardSources): Promise<AttentionItem[]> {
  const entries = await listAttention(attentionDirFor(sources.source.path)).catch(() => []);
  return entries.map(attentionFromStore);
}

// ---------------------------------------------------------------------------
// Today
// ---------------------------------------------------------------------------

const TODAY_EVENTS = { merged: 'merge.merged', completed: 'workflow.completed', failed: 'workflow.failed', paused: 'workflow.paused' } as const;
const todayCache = new Map<string, { expires: number; counts: Map<string, number> | null }>();

/** Local midnight of `now` in the process time zone. */
export function localMidnight(now: Date): Date {
  const midnight = new Date(now.getTime());
  midnight.setHours(0, 0, 0, 0);
  return midnight;
}

function countsFor(workspaceRoot: string, since: string): Map<string, number> | null {
  const nowMs = Date.now();
  const key = `${path.resolve(workspaceRoot)}\0${since}`;
  const cached = todayCache.get(key);
  if (cached && cached.expires > nowMs) return cached.counts;
  const reader = EpisodeReader.open(workspaceRoot);
  let counts: Map<string, number> | null = null;
  try {
    if (reader.available) counts = reader.countEvents(Object.values(TODAY_EVENTS), since);
  } finally {
    reader.close();
  }
  todayCache.delete(key);
  todayCache.set(key, { expires: nowMs + TODAY_CACHE_MS, counts });
  if (todayCache.size > 100) todayCache.delete(todayCache.keys().next().value!);
  return counts;
}

/** Counts since local midnight across the repos' episode stores; null when none could be read. */
export function todayStats(sources: DashboardSources, now: Date): TodayStats | null {
  const since = localMidnight(now).toISOString();
  const roots = [...new Set(sources.repos.map((repo) => repo.workspace_root).filter((root): root is string => Boolean(root)).map((root) => path.resolve(root)))];
  const stats: TodayStats = { since, merged: 0, completed: 0, failed: 0, paused: 0 };
  let read = false;
  for (const root of roots) {
    const counts = countsFor(root, since);
    if (!counts) continue;
    read = true;
    for (const [field, event] of Object.entries(TODAY_EVENTS) as Array<[keyof typeof TODAY_EVENTS, string]>) stats[field] += counts.get(event) ?? 0;
  }
  return read ? stats : null;
}

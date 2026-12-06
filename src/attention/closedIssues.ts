import type { AttentionItem } from './attention.js';

/**
 * Reminders an agent raises about an issue stay open until someone dismisses them, so a reminder
 * about an issue that has since been closed lingers on the dashboard and in Telegram. This sweep
 * looks up the issue behind each open reminder for one repository and resolves the reminder once
 * the issue is closed.
 *
 * Connection and permission reminders are about the machine, not the issue they were raised from
 * (ten tasks missing the same token share one item), and triage reminders resolve themselves, so
 * both are left alone.
 */

export const CLOSED_ISSUE_SWEEP_INTERVAL_MS = 15 * 60_000;
/** GitHub lookups per sweep; the rest wait for the next one. */
export const CLOSED_ISSUE_SWEEP_MAX_LOOKUPS = 20;

const MACHINE_KINDS = new Set<AttentionItem['kind']>(['connection', 'permission']);
const TRIAGE_KEY = /^decision:triage:/;

/**
 * The issue (or pull request) number an open reminder is about, when it belongs to `repoId`.
 * Reads the bridge task key first, then the ref (`repo#n` or `owner/repo#n`), then the URL.
 */
export function reminderIssueNumber(item: AttentionItem, repoId: string, options: { machineKinds?: boolean } = {}): number | null {
  if (item.status !== 'open' || TRIAGE_KEY.test(item.key)) return null;
  if (MACHINE_KINDS.has(item.kind) && !options.machineKinds) return null;
  const { source } = item;
  if (source.type !== 'task' && source.type !== 'agent') return null;
  if (source.repo_id !== repoId) return null;
  if (source.task_key) {
    // A task key names the run: a loop's key names no issue, whatever the ref says.
    const fromKey = /^(.+)#([1-9]\d*)$/.exec(source.task_key);
    return fromKey && fromKey[1] === repoId ? Number(fromKey[2]) : null;
  }
  const fromRef = /^(?:[^#\s]+)?#([1-9]\d*)$/.exec(source.ref?.trim() ?? '');
  if (fromRef) return Number(fromRef[1]);
  const fromUrl = /\/(?:issues|pull)\/([1-9]\d*)\/?$/.exec(source.url ?? '');
  return fromUrl ? Number(fromUrl[1]) : null;
}

export interface ClosedIssueSweepOptions {
  items: AttentionItem[];
  repoId: string;
  /** The issue's state ('open', 'closed'), or null when it can't be found. */
  issueState: (number: number) => Promise<string | null>;
  resolve: (id: string, resolution: string) => Promise<void>;
  maxLookups?: number;
  /** Where in the oldest-first list this sweep starts, so issues past the lookup budget get their turn. */
  start?: number;
}

export async function resolveRemindersForClosedIssues(options: ClosedIssueSweepOptions): Promise<{ resolved: string[]; checked: number[]; next: number }> {
  const byIssue = new Map<number, AttentionItem[]>();
  for (const item of options.items) {
    const number = reminderIssueNumber(item, options.repoId);
    if (number === null) continue;
    byIssue.set(number, [...(byIssue.get(number) ?? []), item]);
  }
  const resolved: string[] = [];
  const checked: number[] = [];
  const budget = options.maxLookups ?? CLOSED_ISSUE_SWEEP_MAX_LOOKUPS;
  const order = [...byIssue.entries()].sort((a, b) => oldest(a[1]).localeCompare(oldest(b[1])));
  // Past the budget, later sweeps carry on where this one stopped instead of rechecking the same issues.
  const start = order.length > budget ? (options.start ?? 0) % order.length : 0;
  const turn = [...order.slice(start), ...order.slice(0, start)].slice(0, budget);
  for (const [number, items] of turn) {
    checked.push(number);
    if ((await options.issueState(number))?.toLowerCase() !== 'closed') continue;
    for (const item of items) {
      await options.resolve(item.id, `the issue (#${number}) was closed`);
      resolved.push(item.id);
    }
  }
  return { resolved, checked, next: order.length > budget ? (start + turn.length) % order.length : 0 };
}

function oldest(items: AttentionItem[]): string {
  return items.map((item) => item.first_seen).sort()[0] ?? '';
}

/**
 * When a paused task resumes (the user answered it, from the dashboard, Telegram or GitHub), the
 * reminders its agent raised before the pause have been dealt with or are about to be rechecked:
 * the resumed agent raises them again if the problem is still there. Resolves the open reminders
 * about that issue last seen before the resume. A connection or permission reminder is resolved
 * only when it was raised once, so one shared by several tasks stays open.
 */
export async function resolveRemindersForResumedIssue(options: {
  items: AttentionItem[];
  repoId: string;
  issueNumber: number;
  /** When the resumed run started; reminders seen after it are about this run and stay. */
  before: string;
  resolve: (id: string, resolution: string) => Promise<void>;
}): Promise<string[]> {
  const resolved: string[] = [];
  for (const item of options.items) {
    if (reminderIssueNumber(item, options.repoId, { machineKinds: true }) !== options.issueNumber) continue;
    if (item.last_seen >= options.before) continue;
    if (MACHINE_KINDS.has(item.kind) && item.count > 1) continue;
    await options.resolve(item.id, `the issue (#${options.issueNumber}) was answered and its agent resumed`);
    resolved.push(item.id);
  }
  return resolved;
}

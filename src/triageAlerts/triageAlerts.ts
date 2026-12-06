import fs from 'node:fs/promises';
import path from 'node:path';

import type { RaiseAttentionInput } from '../attention/attention.js';
import type { WatchIssue } from '../buildWatch/buildWatch.js';

/**
 * Loops, grooming and people file issues; a high-priority issue that nobody queues for an agent sits in the backlog
 * unseen. This check finds open issues with one of the top two priority labels that aren't queued, in progress, or
 * already waiting on the user through another channel, and sends each one to Telegram once as an attention item.
 * The item resolves on its own when the issue is queued, closed, paused, groomed or lowered in priority.
 */

export interface TriageAlertsOptions {
  github: { readonly repository: string; listOpenIssuesWithLabel(label: string): Promise<WatchIssue[]> };
  repoId: string;
  priorityLabels: Record<string, number> | null;
  /** Labels that mean the issue is already handled: queued, running, paused for the user, in grooming, closed out. */
  handledLabels: string[];
  state: TriageAlertsState;
  now?: Date;
  /** Give agents and people time to label a new issue before calling it buried. */
  graceMs?: number;
  raiseAttention: (input: RaiseAttentionInput) => Promise<void>;
  resolveAttention: (key: string, resolution: string) => Promise<void>;
}

export interface TriageAlertsState {
  /** Issue number → when it was sent. Kept while the issue stays untriaged, so a dismissed item isn't sent again. */
  notified: Record<string, string>;
}

export const TRIAGE_ALERT_GRACE_MS = 30 * 60_000;
export const TRIAGE_ALERT_INTERVAL_MS = 15 * 60_000;
/** Lifecycle labels that already put an issue in front of the user or an agent (the tracker's own labels are added). */
export const HANDLED_LABELS = ['ready-for-agent', 'agent-running', 'needs-info', 'ready-for-human', 'requires-grooming', 'blocked', 'wontfix', 'interactive', 'epic', 'symphony-failed'];

export const triageAlertsStatePath = (workspaceRoot: string) => path.join(workspaceRoot, '.symphony', 'triage-alerts.json');
export const triageAttentionKey = (repoId: string, number: number) => `decision:triage:${repoId}#${number}`;

export async function readTriageAlertsState(file: string): Promise<TriageAlertsState> {
  try {
    const parsed = JSON.parse(await fs.readFile(file, 'utf8')) as Partial<TriageAlertsState>;
    return { notified: parsed.notified ?? {} };
  } catch {
    return { notified: {} };
  }
}

export async function writeTriageAlertsState(file: string, state: TriageAlertsState): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(temp, `${JSON.stringify(state, null, 2)}\n`);
  await fs.rename(temp, file);
}

/** The two highest priority labels (p0 and p1, or "urgent" and "high"). */
export function urgentPriorityLabels(priorityLabels: Record<string, number> | null): string[] {
  if (!priorityLabels) return [];
  return Object.entries(priorityLabels).sort((a, b) => a[1] - b[1]).slice(0, 2).map(([name]) => name);
}

export async function runTriageAlerts(options: TriageAlertsOptions): Promise<{ raised: number[]; resolved: number[] }> {
  const { github, repoId, state } = options;
  const now = options.now ?? new Date();
  const grace = options.graceMs ?? TRIAGE_ALERT_GRACE_MS;
  const handled = new Set(options.handledLabels.map((label) => label.toLowerCase()));
  const labels = urgentPriorityLabels(options.priorityLabels);
  if (!labels.length) return { raised: [], resolved: [] };

  const untriaged = new Map<number, { issue: WatchIssue; priority: string }>();
  for (const priority of labels) {
    for (const issue of await github.listOpenIssuesWithLabel(priority)) {
      if (untriaged.has(issue.number)) continue;
      if ((issue.labels ?? []).some((label) => handled.has(label))) continue;
      if (issue.created_at && now.getTime() - Date.parse(issue.created_at) < grace) continue;
      untriaged.set(issue.number, { issue, priority });
    }
  }

  const raised: number[] = [];
  for (const [number, { issue, priority }] of untriaged) {
    if (state.notified[String(number)]) continue;
    const ref = `${repoId}#${number}`;
    await options.raiseAttention({
      key: triageAttentionKey(repoId, number),
      kind: 'decision',
      summary: `${ref} is ${priority} but nobody has queued it for an agent: ${issue.title}`,
      action: 'Reply to queue it for an agent, groom it, lower its priority or close it (or say what you want done). Reply "done" to dismiss.',
      source: { type: 'task', repo_id: repoId, ref, url: issue.url },
    });
    state.notified[String(number)] = now.toISOString();
    raised.push(number);
  }

  const resolved: number[] = [];
  for (const key of Object.keys(state.notified)) {
    const number = Number(key);
    if (untriaged.has(number)) continue;
    delete state.notified[key];
    await options.resolveAttention(triageAttentionKey(repoId, number), 'the issue was queued, closed, paused or reprioritized');
    resolved.push(number);
  }
  return { raised, resolved };
}

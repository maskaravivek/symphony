import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

/**
 * "Needs your attention" items: anything outside a task that only the user can resolve, such as a
 * missing connection, a command that needs sudo, a decision, a deadline, or a Symphony failure
 * that will not fix itself. Agents raise them with a SYMPHONY_ATTENTION block (without pausing),
 * Symphony raises them from its own checks, and the Telegram bridge delivers them.
 *
 * Items live as one JSON file each, so the orchestrator, the bridge and the CLI can share them
 * without a lock. A key identifies the underlying problem: raising the same key again updates the
 * open item instead of sending another message.
 */

export const ATTENTION_KINDS = ['connection', 'permission', 'decision', 'deadline', 'failure', 'other'] as const;
export type AttentionKind = typeof ATTENTION_KINDS[number];

export interface AttentionSource {
  type: 'task' | 'loop' | 'job' | 'system' | 'agent';
  repo_id?: string | null;
  /** Issue identifier, loop id or job id. */
  ref?: string | null;
  url?: string | null;
  /** Bridge task key ("<repo>#<n>" or "<repo>#loop:<id>") when a reply of "retry" can resume it. */
  task_key?: string | null;
}

export interface AttentionItem {
  id: string;
  key: string;
  kind: AttentionKind;
  summary: string;
  action: string;
  deadline: string | null;
  source: AttentionSource;
  status: 'open' | 'resolved';
  first_seen: string;
  last_seen: string;
  count: number;
  notified_at: string | null;
  resolved_at: string | null;
  resolution: string | null;
}

export interface RaiseAttentionInput {
  kind: AttentionKind;
  summary: string;
  action: string;
  source: AttentionSource;
  /** Stable name for the problem (for example "posthog"); defaults to the summary. */
  topic?: string | null;
  deadline?: string | null;
  /** Overrides the derived key. */
  key?: string | null;
}

/** The shared store sits next to the server config (or workflow) so every Symphony process agrees on it. */
export function attentionDirFor(configOrWorkflowPath: string): string {
  return path.join(path.dirname(path.resolve(configOrWorkflowPath)), '.symphony', 'attention');
}

/**
 * Bridge task key for an item raised from the command line: `--repo ratelens --ref owner/ratelens#34`
 * (or `#34`, `34`) links it to issue 34, so "retry" can rerun it. Null when the ref names no issue.
 */
export function issueTaskKey(repoId: string | null | undefined, ref: string | null | undefined): string | null {
  if (!repoId || !ref) return null;
  const number = /^(?:[^#\s]*#)?([1-9]\d*)$/.exec(ref.trim());
  return number ? `${repoId}#${number[1]}` : null;
}

const slug = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'item';

/**
 * Connections and permissions are about the machine, not one task: ten tasks missing the same
 * PostHog connection are one problem. Everything else is scoped to where it came from.
 */
export function attentionKey(input: Pick<RaiseAttentionInput, 'kind' | 'topic' | 'summary' | 'source' | 'key'>): string {
  if (input.key) return input.key;
  const topic = slug(input.topic || input.summary);
  if (input.kind === 'connection' || input.kind === 'permission') return `${input.kind}:${topic}`;
  return `${input.kind}:${input.source.repo_id ?? 'symphony'}:${input.source.ref ?? input.source.type}:${topic}`;
}

const idFor = (key: string) => createHash('sha256').update(key).digest('hex').slice(0, 10);

async function writeItem(dir: string, item: AttentionItem): Promise<void> {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `${item.id}.json`);
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, JSON.stringify(item, null, 2), { mode: 0o600 });
    await fs.rename(temporary, file);
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

function validItem(value: unknown): value is AttentionItem {
  const item = value as AttentionItem;
  return Boolean(item && typeof item.id === 'string' && typeof item.key === 'string' && ATTENTION_KINDS.includes(item.kind)
    && typeof item.summary === 'string' && typeof item.action === 'string' && (item.status === 'open' || item.status === 'resolved')
    && item.source && typeof item.source.type === 'string');
}

export async function readAttention(dir: string, idOrKey: string): Promise<AttentionItem | null> {
  const id = /^[a-f0-9]{10}$/.test(idOrKey) ? idOrKey : idFor(idOrKey);
  try {
    const item = JSON.parse(await fs.readFile(path.join(dir, `${id}.json`), 'utf8'));
    return validItem(item) ? item : null;
  } catch {
    return null;
  }
}

export async function listAttention(dir: string, options: { status?: 'open' | 'resolved' | 'all' } = {}): Promise<AttentionItem[]> {
  const status = options.status ?? 'open';
  const names = await fs.readdir(dir).catch(() => [] as string[]);
  const items: AttentionItem[] = [];
  for (const name of names) {
    if (!/^[a-f0-9]{10}\.json$/.test(name)) continue;
    const item = await readAttention(dir, name.slice(0, 10));
    if (item && (status === 'all' || item.status === status)) items.push(item);
  }
  return items.sort((a, b) => a.first_seen.localeCompare(b.first_seen));
}

/** Opens an item, or refreshes the open one for the same problem. A resolved item reopens and is delivered again. */
export async function raiseAttention(dir: string, input: RaiseAttentionInput, now = new Date()): Promise<AttentionItem> {
  const key = attentionKey(input);
  const existing = await readAttention(dir, key);
  const at = now.toISOString();
  const reopened = !existing || existing.status === 'resolved';
  const item: AttentionItem = {
    id: idFor(key),
    key,
    kind: input.kind,
    summary: input.summary.trim().slice(0, 500),
    action: input.action.trim().slice(0, 1500),
    deadline: input.deadline ?? existing?.deadline ?? null,
    source: input.source,
    status: 'open',
    first_seen: reopened ? at : existing.first_seen,
    last_seen: at,
    count: reopened ? 1 : existing.count + 1,
    notified_at: reopened ? null : existing.notified_at,
    resolved_at: null,
    resolution: null,
  };
  await writeItem(dir, item);
  return item;
}

export async function resolveAttention(dir: string, idOrKey: string, resolution: string, now = new Date()): Promise<AttentionItem | null> {
  const item = await readAttention(dir, idOrKey);
  if (!item || item.status === 'resolved') return null;
  const resolved: AttentionItem = { ...item, status: 'resolved', resolved_at: now.toISOString(), resolution };
  await writeItem(dir, resolved);
  return resolved;
}

export async function markAttentionNotified(dir: string, id: string, now = new Date()): Promise<void> {
  const item = await readAttention(dir, id);
  if (item && item.status === 'open') await writeItem(dir, { ...item, notified_at: now.toISOString() });
}

export interface AttentionBlock {
  kind: AttentionKind;
  topic: string | null;
  summary: string;
  action: string;
  deadline: string | null;
}

/** Every SYMPHONY_ATTENTION ... END_SYMPHONY_ATTENTION block in an agent's final message. */
export function parseAttentionBlocks(message: string | null | undefined): AttentionBlock[] {
  if (!message) return [];
  const blocks: AttentionBlock[] = [];
  const pattern = /(?:^|\n)\s*SYMPHONY_ATTENTION\s*\n([\s\S]*?)\n\s*END_SYMPHONY_ATTENTION/g;
  for (const match of message.matchAll(pattern)) {
    const fields: Record<string, string[]> = {};
    let field: string | null = null;
    for (const line of match[1]!.split('\n')) {
      const named = /^\s*(kind|topic|summary|action|deadline):\s*(.*)$/i.exec(line);
      if (named) {
        field = named[1]!.toLowerCase();
        fields[field] = named[2] ? [named[2]] : [];
      } else if (field) fields[field]!.push(line.trim());
    }
    const value = (name: string) => (fields[name] ?? []).join('\n').trim() || null;
    const summary = value('summary'), action = value('action');
    if (!summary || !action) continue;
    const kindText = (value('kind') ?? 'other').toLowerCase().split(/[\s|,]/)[0]!;
    const deadline = value('deadline');
    blocks.push({
      kind: (ATTENTION_KINDS as readonly string[]).includes(kindText) ? kindText as AttentionKind : 'other',
      topic: value('topic'),
      summary,
      action,
      deadline: deadline && Number.isFinite(Date.parse(deadline)) ? new Date(deadline).toISOString() : null,
    });
  }
  return blocks;
}

/** Appended to every agent prompt Symphony builds. */
export const ATTENTION_PROTOCOL = `Needs-attention protocol:
If something outside this task needs the user — a missing or expired connection, login or credential; a tool that is not installed; a command that needs sudo or a permission only they can grant; a deadline they must act on — do not work around it with credentials you were not given. Do what you can without it, then add one block per item to your final response:

SYMPHONY_ATTENTION
kind: <connection | permission | decision | deadline | failure>
topic: <short stable name, e.g. posthog, cloudflare-wrangler, sudo-pmset>
summary: <one line: what is wrong and what it blocked>
action: <exactly what the user needs to do>
deadline: <ISO 8601 time, only when there is one>
END_SYMPHONY_ATTENTION

Symphony sends these to the user on Telegram without stopping this run. Use SYMPHONY_PAUSE instead when you cannot continue at all without an answer.`;

const KIND_LABEL: Record<AttentionKind, string> = {
  connection: 'Connection', permission: 'Permission', decision: 'Decision', deadline: 'Deadline', failure: 'Failure', other: 'Needs you',
};

export function describeAttentionSource(source: AttentionSource): string {
  const where = [source.repo_id, source.ref].filter(Boolean).join(' ');
  if (source.type === 'system') return where ? `Symphony · ${where}` : 'Symphony';
  return where || source.type;
}

export function formatAttentionMessage(item: AttentionItem, reminder = false): string {
  const lines = [
    `${reminder ? 'Still open' : 'Needs your attention'} · ${KIND_LABEL[item.kind]}${item.count > 1 ? ` (seen ${item.count}×)` : ''}`,
    item.summary,
    `From: ${describeAttentionSource(item.source)}${item.source.url ? `\n${item.source.url}` : ''}`,
    '',
    `What to do: ${item.action}`,
  ];
  if (item.deadline) lines.push(`Deadline: ${item.deadline.replace('T', ' ').slice(0, 16)} UTC`);
  lines.push('', `Reply "done" when it's handled${item.source.task_key ? ', "retry" to run it again' : ''}, or reply with a question.`);
  return lines.join('\n');
}

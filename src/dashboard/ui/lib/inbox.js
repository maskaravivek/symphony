// Pure inbox logic: what kind of thing an attention item is, which sidebar
// group it belongs to, how it is labelled, what the action buttons say, and
// the sentences on Home. No DOM access; safe to import from node tests.

import { attentionGroup, attentionTitle, attentionLabel, parseTime, relTime, plural, taskRef } from './format.js';
import { splitTaskKey } from './router.js';

// ---------------------------------------------------------------------------
// Kind, group, tag
// ---------------------------------------------------------------------------

/** Kind for servers that do not send `kind` yet, from the attention reason. */
const REASON_KIND = {
  needs_info: 'question',
  loop_question: 'question',
  waiting_human: 'handoff',
  ready_for_review: 'code_review',
  review_blocked: 'code_review',
  merge_blocked: 'code_review',
  failed: 'failed',
  retry_exhausted: 'failed',
  loop_failed: 'failed',
};

export const INBOX_KINDS = ['question', 'plan_approval', 'grooming_decision', 'code_review', 'handoff', 'failed', 'attention', 'system'];

export function inboxKind(item) {
  if (item && INBOX_KINDS.includes(item.kind)) return item.kind;
  return REASON_KIND[item?.reason] ?? 'system';
}

/** Sidebar group for an attention item: `you`, `stuck`, or `limits` (Home only). */
export function inboxGroup(item) {
  const kind = inboxKind(item);
  if (kind === 'failed') return 'stuck';
  if (kind === 'system') {
    const group = attentionGroup(item.reason);
    return group === 'limits' ? 'limits' : 'stuck';
  }
  return 'you';
}

export function hasOptions(item) {
  return Array.isArray(item?.question?.options) && item.question.options.length > 0;
}

const LEVEL_TONE = { ok: 'good', warn: 'warn', bad: 'bad', unknown: 'neutral' };

/** Text label + tone for an attention item. The label always carries the meaning. */
export function itemTag(item) {
  const kind = inboxKind(item);
  switch (kind) {
    case 'question': return hasOptions(item) ? { label: 'Quick pick', tone: 'good' } : { label: 'Question', tone: 'accent' };
    case 'plan_approval': return { label: 'Plan approval', tone: 'review' };
    case 'grooming_decision': return { label: 'Grooming decision', tone: 'review' };
    case 'code_review': return { label: 'Code review', tone: 'review' };
    case 'handoff': return { label: 'Handoff', tone: 'warn' };
    case 'failed': return { label: 'Failed', tone: 'bad' };
    case 'attention': return { label: 'Attention', tone: 'warn' };
    default: return { label: attentionLabel(item?.reason), tone: LEVEL_TONE[item?.level] ?? 'neutral' };
  }
}

const LEADS = {
  question: 'The agent is asking',
  plan_approval: 'The agent wants a plan approved',
  grooming_decision: 'Grooming needs your decision',
  code_review: 'Ready for your review',
  handoff: 'Handed to you',
  failed: 'Why it stopped',
  attention: 'You are asked to',
  system: 'What is wrong',
};

export function leadLabel(item) {
  const kind = inboxKind(item);
  if (kind === 'code_review' && item?.reason && item.reason !== 'ready_for_review') return 'Blocked on review';
  return LEADS[kind] ?? LEADS.system;
}

/** The one line that says what is asked: the agent's question, else the item's own words. */
export function itemGlance(item) {
  const question = item?.question?.text?.trim();
  if (question) return question;
  const required = item?.required_action?.trim();
  if (required) return required;
  const detail = item?.detail?.trim();
  if (detail) return detail;
  return attentionTitle(item ?? {}).title;
}

/** True when a running task's last activity is a command or tool call rather than something the agent wrote. */
export function activityIsCall(task) {
  const kind = task?.last_activity_kind;
  if (kind) return kind === 'command' || kind === 'tool';
  return /^\$ /.test(task?.last_activity ?? '');
}

/** `repo #n`, `repo PR #n`, `repo loop`, or just the repository. */
export function itemRef(item) {
  const repo = item?.repo_id ?? 'Symphony';
  const parts = item?.task_key ? splitTaskKey(item.task_key) : null;
  if (parts?.loopId != null || item?.loop_id) return `${repo} loop`;
  const prFirst = inboxKind(item) === 'code_review' || item?.issue_number == null;
  if (prFirst && item?.pr_number != null) return `${repo} PR #${item.pr_number}`;
  if (item?.issue_number != null) return `${repo} #${item.issue_number}`;
  return repo;
}

/** Ref for a TaskSummary / RunningTask. */
export function taskItemRef(task) {
  if (!task) return '';
  if (task.loop_id) return `${task.repo_id} loop`;
  return `${task.repo_id} ${taskRef(task)}`.trim();
}

/** The item's title, without the state suffix the server appends; for loops, the loop id. */
export function itemTitle(item) {
  const parts = item?.task_key ? splitTaskKey(item.task_key) : null;
  const { title } = attentionTitle(item ?? {});
  if (parts?.loopId && /has a question$/i.test(title)) return parts.loopId;
  return title;
}

/** Where "Open on GitHub" goes: the PR when there is one, else the issue. */
export function githubUrl(item) {
  return item?.pr_url || item?.issue_url || null;
}

// `#12`, `repo#12` or `owner/repo#12`, not part of a longer word, path or URL. Six digits is a color.
const GITHUB_REF = /(?<![\w/#&.-])((?:[\w.-]+\/)?[\w.-]+)?#([1-9]\d{0,4})(?![\w-])/g;

function repoBase(name, repoId, repos) {
  if (name?.includes('/')) return `https://github.com/${name}`;
  const repo = repos.find((r) => r.repo_id === (name ?? repoId)) ?? (name ? repos.find((r) => r.repo === name) : null);
  return repo?.owner && repo?.repo ? `https://github.com/${repo.owner}/${repo.repo}` : null;
}

/**
 * Splits text into plain strings and `{ label, url }` GitHub references. A bare `#12` belongs to
 * `repoId`; a reference to a repository Symphony does not know stays text. GitHub redirects an
 * `/issues/` URL to the pull request when the number is one.
 */
export function githubRefs(text, { repoId = null, repos = [] } = {}) {
  const source = String(text ?? '');
  const parts = [];
  let last = 0;
  for (const match of source.matchAll(GITHUB_REF)) {
    const base = repoBase(match[1], repoId, repos);
    if (!base) continue;
    if (match.index > last) parts.push(source.slice(last, match.index));
    parts.push({ label: match[0], url: `${base}/issues/${match[2]}` });
    last = match.index + match[0].length;
  }
  if (last < source.length) parts.push(source.slice(last));
  return parts;
}

/** A reminder raised by a loop names its issue only in its text; link it when it names exactly one. */
function mentionedUrl(item, repos) {
  if (inboxKind(item) !== 'attention') return null;
  const text = [item.title, item.required_action, item.detail].filter(Boolean).join('\n');
  const urls = githubRefs(text, { repoId: item.repo_id, repos }).filter((p) => typeof p !== 'string').map((p) => p.url);
  return new Set(urls.map((url) => url.toLowerCase())).size === 1 ? urls[0] : null;
}

// ---------------------------------------------------------------------------
// Groups
// ---------------------------------------------------------------------------

const GROUP_ORDER = { you: 0, stuck: 1, limits: 2 };

function attentionEntry(item, group, id, repos) {
  return {
    id,
    type: 'attention',
    group,
    item,
    kind: inboxKind(item),
    tag: itemTag(item),
    glance: itemGlance(item),
    ref: itemRef(item),
    title: itemTitle(item),
    url: githubUrl(item) ?? mentionedUrl(item, repos),
    repos,
    since: item.since,
    repoId: item.repo_id,
    taskKey: item.task_key,
  };
}

function taskTitle(t) {
  return t.title ?? t.loop_id ?? t.issue_identifier ?? t.task_key;
}

/**
 * Build the sidebar from an OverviewState.
 * Returns { you, stuck, limits, running, next, done, entries } where `entries`
 * is the flat sidebar order (you, stuck, running, next, done).
 * A task appears once: its attention item wins over running/queued/done rows,
 * except a stalled run, which stays under Running with a "Stalled" tag.
 */
export function buildInbox(ov, { repo = '', handled = new Set() } = {}) {
  const empty = { you: [], stuck: [], limits: [], running: [], next: [], done: [], entries: [] };
  if (!ov) return empty;
  const repoOk = (id) => !repo || id == null || id === repo;
  const taskRepoOk = (id) => !repo || id === repo;
  const running = (ov.running ?? []).filter((r) => taskRepoOk(r.repo_id));
  const runningKeys = new Set(running.map((r) => r.task_key));
  const attention = (ov.attention ?? [])
    .filter((a) => !handled.has(a.id) && repoOk(a.repo_id))
    .map((a, i) => ({ a, i, g: inboxGroup(a) }))
    .sort((x, y) => GROUP_ORDER[x.g] - GROUP_ORDER[y.g] || x.i - y.i);

  const out = { you: [], stuck: [], limits: [], running: [], next: [], done: [], entries: [] };
  const claimed = new Set();
  const stalled = new Map();
  for (const { a, g } of attention) {
    if (a.reason === 'stale_run' && a.task_key && runningKeys.has(a.task_key)) {
      stalled.set(a.task_key, a);
      continue;
    }
    let id = `notice:${a.id}`;
    if (a.task_key && !claimed.has(a.task_key)) {
      id = `task:${a.task_key}`;
      claimed.add(a.task_key);
    }
    out[g].push(attentionEntry(a, g, id, ov.repos ?? []));
  }

  for (const r of running) {
    if (claimed.has(r.task_key)) continue;
    claimed.add(r.task_key);
    const stale = stalled.get(r.task_key) ?? null;
    out.running.push({
      id: `task:${r.task_key}`,
      type: 'running',
      group: 'running',
      task: r,
      stalled: stale,
      tag: stale ? { label: 'Stalled', tone: 'warn' } : { label: 'Running', tone: 'accent' },
      glance: taskTitle(r),
      activity: r.last_activity?.trim() || null,
      activityMono: activityIsCall(r),
      ref: taskItemRef(r),
      title: taskTitle(r),
      since: r.last_activity_at ?? r.started_at,
      repoId: r.repo_id,
      taskKey: r.task_key,
    });
  }
  for (const t of ov.upcoming ?? []) {
    if (!taskRepoOk(t.repo_id) || claimed.has(t.task_key)) continue;
    claimed.add(t.task_key);
    const retrying = t.lifecycle === 'retrying';
    out.next.push({
      id: `task:${t.task_key}`,
      type: 'upcoming',
      group: 'next',
      task: t,
      tag: retrying ? { label: 'Retrying', tone: 'warn' } : { label: 'Queued', tone: 'neutral' },
      glance: taskTitle(t),
      ref: taskItemRef(t),
      title: taskTitle(t),
      since: retrying ? t.retry_not_before : t.updated_at,
      repoId: t.repo_id,
      taskKey: t.task_key,
    });
  }
  for (const t of ov.recent_done ?? []) {
    if (!taskRepoOk(t.repo_id) || claimed.has(t.task_key)) continue;
    claimed.add(t.task_key);
    out.done.push({
      id: `task:${t.task_key}`,
      type: 'done',
      group: 'done',
      task: t,
      tag: { label: 'Done', tone: 'neutral' },
      glance: taskTitle(t),
      ref: taskItemRef(t),
      title: taskTitle(t),
      since: t.updated_at,
      repoId: t.repo_id,
      taskKey: t.task_key,
    });
  }
  out.entries = [...out.you, ...out.stuck, ...out.running, ...out.next, ...out.done];
  return out;
}

/** How many items wait on the user, per repository (for the filter's option labels). */
export function waitingByRepo(ov, { handled = new Set() } = {}) {
  const counts = new Map();
  for (const a of ov?.attention ?? []) {
    if (handled.has(a.id) || !a.repo_id || inboxGroup(a) !== 'you') continue;
    counts.set(a.repo_id, (counts.get(a.repo_id) ?? 0) + 1);
  }
  return counts;
}

/** Next/previous sidebar selection for j/k. `order` is ['home', ...entry ids]. */
export function stepSelection(order, current, delta) {
  if (!order.length) return null;
  const index = order.indexOf(current ?? 'home');
  if (index < 0) return order[0];
  return order[Math.max(0, Math.min(order.length - 1, index + delta))];
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

/** Text sent with an action: the picked option, plus the typed note as a new paragraph. */
export function composeReply(option, note) {
  const o = String(option ?? '').trim();
  const n = String(note ?? '').trim();
  if (o && n) return `${o}\n\n${n}`;
  return o || n;
}

/** Id of the scheduled loop an item came from. One-off jobs share the loop key format but are not loops. */
const JOB_ID = /^job-[a-f0-9]{8}$/;
export function itemLoopId(item) {
  const id = item?.task_key ? splitTaskKey(item.task_key)?.loopId : null;
  return id && !JOB_ID.test(id) ? id : null;
}

/**
 * Buttons for an item, in display order. Each: { action, label, disabled, primary, text }.
 * `text` is what would be sent (undefined when nothing is to be sent).
 */
export function actionButtons({ kind, actions = [], options = [], picked = null, note = '', loop = false }) {
  const has = (a) => actions.includes(a);
  // Attention store actions carry no text.
  const text = kind === 'attention' ? '' : composeReply(picked, note);
  const typed = kind !== 'attention' && String(note ?? '').trim().length > 0;
  const buttons = [];
  if (has('approve_plan')) {
    buttons.push({ action: 'approve_plan', label: 'Approve plan', disabled: false, text: text || undefined });
    if (has('reply')) buttons.push({ action: 'reply', label: 'Send as feedback', disabled: !text, text: text || undefined });
  } else if (has('reply')) {
    let label;
    if (kind === 'code_review') label = 'Send back with feedback';
    else if (picked) label = `Answer "${picked}" and resume`;
    else if (typed) label = 'Send reply and resume';
    else label = options.length ? 'Pick an option or write a reply' : 'Write a reply to send';
    buttons.push({ action: 'reply', label, disabled: !text, text: text || undefined });
  }
  if (has('retry')) buttons.push({ action: 'retry', label: `${loop ? 'Run loop again' : 'Retry'}${typed ? ' with this hint' : ''}`, disabled: false, text: text || undefined });
  if (has('queue')) buttons.push({ action: 'queue', label: 'Queue for an agent', disabled: false, text: undefined });
  // Closing asks first (see `confirm`): it changes GitHub and nothing here undoes it.
  if (has('close_issue')) {
    buttons.push({ action: 'close_issue', label: 'Close issue', disabled: false, text: kind === 'attention' ? undefined : String(note ?? '').trim() || undefined, confirm: 'Close this issue on GitHub? Nothing will be requeued.' });
  }
  if (has('resolve')) buttons.push({ action: 'resolve', label: 'Dismiss', disabled: false, text: undefined });
  // A code review's primary action is reviewing on GitHub; dashboard buttons stay secondary.
  // Closing and dismissing are never the highlighted choice when something else is offered.
  const lead = buttons.find((b) => b.action !== 'close_issue' && b.action !== 'resolve') ?? buttons[0];
  buttons.forEach((b) => { b.primary = b === lead && kind !== 'code_review'; });
  return buttons;
}

/** Whether the item takes typed text (reply box shown). Attention store actions take none. */
export function acceptsText(actions = [], kind = null) {
  if (kind === 'attention') return false;
  return actions.some((a) => a === 'reply' || a === 'approve_plan' || a === 'retry');
}

/** Label and placeholder for the reply box. */
export function noteLabels(kind, actions = [], withOptions = false) {
  if (actions.includes('approve_plan')) return { label: 'Changes you want in the plan (optional for approval)', placeholder: 'For example: split the storage change into its own release' };
  if (kind === 'code_review') return { label: 'Feedback for the agent (only if sending back)', placeholder: 'What should change?' };
  if (actions.includes('reply')) return withOptions ? { label: 'Add a note (optional)', placeholder: 'Or answer in your own words' } : { label: 'Your reply', placeholder: 'Answer in your own words' };
  if (actions.includes('retry')) return { label: 'Hint for the next attempt (optional)', placeholder: 'What should the agent do differently?' };
  return { label: 'Note', placeholder: '' };
}

/** One line under the buttons saying what will happen. */
export function afterLine(item, actions = []) {
  const ref = itemRef(item);
  const loop = item?.task_key && splitTaskKey(item.task_key)?.loopId;
  const kind = inboxKind(item);
  const close = actions.includes('close_issue') ? ' Close issue closes it on GitHub without requeueing anything, for work already done elsewhere.' : '';
  if (kind === 'attention' && actions.includes('queue')) return `Queue for an agent labels ${ref} so Symphony picks it up at the next poll. Close issue closes it on GitHub. Dismiss only removes this reminder, here and on Telegram; the issue stays as it is.`;
  if (close) return afterLine(item, actions.filter((a) => a !== 'close_issue')) + close;
  if (actions.includes('approve_plan')) return `Approving posts your note, if any, on ${ref} and the agent starts implementing in the same workspace. Sending feedback asks for a revised plan instead.`;
  if (actions.includes('reply') && kind === 'code_review') return `Approving and merging happen on GitHub. Sending back posts your feedback on ${ref} and starts another round.`;
  if (actions.includes('reply')) {
    return loop
      ? `Your answer is recorded for the ${loop} loop and it resumes in the same workspace.`
      : `Your answer is posted as a comment on ${ref} and the agent resumes in the same workspace.`;
  }
  const scheduled = itemLoopId(item);
  if (actions.includes('retry') && scheduled) {
    const again = `Run loop again starts the whole ${scheduled} loop again at the next poll`;
    return kind === 'attention'
      ? `${again}; it does not approve or answer this request. Dismiss only removes this reminder, here and on Telegram.`
      : `${again}, with your hint, if any.`;
  }
  if (actions.includes('retry') && item?.attention_id && kind === 'attention') return 'Retry asks Symphony to try this again. Dismiss only removes this reminder, here and on Telegram.';
  if (actions.includes('retry')) return `A retry posts your hint, if any, on ${ref} and gives the agent another attempt.`;
  if (actions.includes('resolve')) return 'Dismiss only removes this reminder, here and on Telegram. It changes nothing on GitHub, so do what it asks first.';
  switch (kind) {
    case 'code_review': return 'Approving, merging and review comments happen on GitHub.';
    case 'handoff': return 'This was handed to you to continue outside the dashboard. Pick it up on GitHub or in the workspace.';
    case 'grooming_decision': return 'Make the decision on GitHub; Symphony picks the issue up again once it is labelled.';
    case 'question': return 'Answer on GitHub; this dashboard cannot reply to it yet.';
    case 'failed': return 'Nothing to retry from here. Look at the evidence below or open it on GitHub.';
    default: return 'Nothing to answer here. Symphony carries on by itself once this clears.';
  }
}

/** Plausible ActionResult message for mock mode. */
export function mockActionMessage(entry, action, text) {
  const ref = entry ? (entry.item ? itemRef(entry.item) : entry.ref) : 'the item';
  switch (action) {
    case 'reply': return `Answer posted on ${ref}. The agent will resume at the next poll.`;
    case 'approve_plan': return `Plan approved on ${ref}${text ? ' with your note' : ''}. Implementation starts at the next poll.`;
    case 'retry': return `${text ? 'Hint posted and r' : 'R'}etry queued for ${ref}. It runs at the next poll.`;
    case 'resolve': return 'Reminder dismissed. Nothing was changed on GitHub.';
    case 'queue': return `${ref} is queued for an agent; it starts at the next poll. This reminder is dismissed.`;
    case 'close_issue': return `${ref} is closed on GitHub. Nothing was requeued.`;
    case 'run_loop': return `${ref} is queued to run now. It starts as soon as an agent is free.`;
    default: return 'Done.';
  }
}

// ---------------------------------------------------------------------------
// Home sentences
// ---------------------------------------------------------------------------

const RUNNING_STATUSES = ['preparing', 'reserved', 'agent-running', 'finalizing', 'running'];

/**
 * State of a scheduled loop for Home: { level, next, last, running }.
 * `next` is a code: running | due | paused | stopped | scheduled | none.
 */
export function loopState(l, now = Date.now()) {
  const due = parseTime(l.next_due_at);
  if (RUNNING_STATUSES.includes(l.status)) return { level: 'ok', next: 'running', running: true };
  if (l.status === 'paused') return { level: 'warn', next: 'paused', running: false };
  if (l.status === 'failed') return { level: 'bad', next: 'stopped', running: false };
  if (l.status === 'retry-wait') return { level: 'warn', next: due != null ? 'scheduled' : 'none', running: false, retrying: true };
  if (due != null && due <= now) return { level: 'ok', next: 'due', running: false };
  if (due != null) return { level: 'ok', next: 'scheduled', running: false };
  return { level: 'ok', next: 'none', running: false };
}

/** "a", "a and b", "a, b and c". */
export function joinList(parts) {
  const list = parts.filter(Boolean);
  if (list.length <= 1) return list.join('');
  return `${list.slice(0, -1).join(', ')} and ${list[list.length - 1]}`;
}

export function briefSentence({ you, stuck, running, repos, repo = '' }) {
  const needs = you ? `${you} ${you === 1 ? 'thing needs' : 'things need'} you` : 'Nothing needs you';
  const where = repo ? `in ${repo}` : `across ${plural(repos, 'repository', 'repositories')}`;
  return `${needs}, ${stuck} stuck, and ${running} running ${where}.`;
}

/** Flags that say something is off with the machine (not merely busy). */
const HEALTH_FLAGS = {
  storage_blocked: 'low disk',
  provider_backoff: 'agent rate limit',
  github_backoff: 'GitHub rate limit',
  tick_error: 'poll error',
  stale_poll: 'stale poll',
  no_heartbeat: 'no heartbeat',
};

/** One-line status for the Home row: "All healthy" or "2 things off: low disk on ledger, …". */
export function healthLine(ov, { repo = '' } = {}) {
  if (!ov) return 'Loading…';
  const issues = [];
  const o = ov.orchestrator;
  if (o && (!o.alive || o.shutting_down || o.level === 'bad' || o.level === 'warn')) {
    issues.push(o.shutting_down ? 'orchestrator shutting down' : !o.alive ? 'orchestrator not running' : 'orchestrator unhealthy');
  }
  for (const r of ov.repos ?? []) {
    if (repo && r.repo_id !== repo) continue;
    if (!r.enabled) continue;
    for (const f of r.flags ?? []) {
      const label = HEALTH_FLAGS[f.kind];
      if (label && (f.level === 'warn' || f.level === 'bad')) issues.push(`${label} on ${r.repo_id}`);
    }
  }
  const unique = [...new Set(issues)];
  if (!unique.length) return 'All healthy';
  const shown = unique.slice(0, 2).join(', ');
  const more = unique.length > 2 ? `, +${unique.length - 2} more` : '';
  return `${plural(unique.length, 'thing')} off: ${shown}${more}`;
}

/** Flags that only mean "busy"; shown without warning colour on Home. */
export const QUIET_FLAGS = new Set(['dispatch_deferred', 'pool_exhausted']);

/** One-line state for a repository row: { text, level } where level is ok/warn/bad. */
export function repoStateLine(r) {
  if (!r.enabled) return { text: 'Disabled', level: 'ok' };
  const flags = [...(r.flags ?? [])].sort((a, b) => rank(a) - rank(b));
  if (!flags.length) return { text: 'Healthy', level: 'ok' };
  const top = flags[0];
  const more = flags.length > 1 ? ` (+${flags.length - 1} more)` : '';
  const level = QUIET_FLAGS.has(top.kind) ? 'ok' : top.level === 'bad' ? 'bad' : top.level === 'warn' ? 'warn' : 'ok';
  return { text: `${top.message}${more}`, level };
}

function rank(flag) {
  const quiet = QUIET_FLAGS.has(flag.kind) ? 10 : 0;
  return quiet + ({ bad: 0, warn: 1, unknown: 2, ok: 3 }[flag.level] ?? 2);
}

/**
 * "Since you last looked, 2h ago: 3 tasks finished, 1 new thing needs you and 1 task failed."
 * Returns null without a previous visit or when nothing changed.
 */
export function sinceLastLooked({ lastVisit, now = Date.now(), recentDone = [], attention = [] }) {
  const t = parseTime(lastVisit);
  if (t == null || t >= now) return null;
  const after = (iso) => {
    const x = parseTime(iso);
    return x != null && x > t && x <= now;
  };
  const done = recentDone.filter((d) => after(d.updated_at)).length;
  const fresh = attention.filter((a) => after(a.since));
  const asks = fresh.filter((a) => inboxGroup(a) === 'you').length;
  const failed = fresh.filter((a) => inboxKind(a) === 'failed').length;
  const other = fresh.filter((a) => inboxGroup(a) !== 'you' && inboxKind(a) !== 'failed');
  const parts = [];
  if (done) parts.push(`${plural(done, 'task')} finished`);
  if (asks) parts.push(`${asks} new ${asks === 1 ? 'thing needs' : 'things need'} you`);
  if (failed) parts.push(`${plural(failed, 'task')} failed`);
  for (const a of other.slice(0, 2)) {
    const title = attentionTitle(a).title;
    parts.push(a.repo_id && !title.startsWith(a.repo_id) ? `${a.repo_id}: ${lowerFirst(title)}` : lowerFirst(title));
  }
  if (other.length > 2) parts.push(`${other.length - 2} more ${other.length - 2 === 1 ? 'notice' : 'notices'}`);
  if (!parts.length) return null;
  return `Since you last looked, ${relTime(lastVisit, now)}: ${joinList(parts)}.`;
}

function lowerFirst(s) {
  const text = String(s ?? '');
  return /^[A-Z][a-z]/.test(text) ? text.charAt(0).toLowerCase() + text.slice(1) : text;
}

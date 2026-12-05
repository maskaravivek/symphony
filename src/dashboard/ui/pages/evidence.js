// Evidence for one task, shown collapsed under an inbox item: "How it got
// here" (timeline plus loop, pull request and epic facts), "Agent output"
// (attempts and the artifact viewer, with Agent log follow), and "Workspace
// and commands". Data comes from /api/tasks/... and is loaded on first use.

import { h, timeEl, disclosure, ui, requestRender, copyText, announce } from '../lib/dom.js';
import {
  repoChip, taskLink, runStatusTag, loopStatusTag, reasonView, extLink, chip, tag, emptyBlock, timeline, markdownView,
  longPre, tabList, tabPanel, errorBlock, loadingBlock, levelTag, limited,
} from '../lib/components.js';
import { agentLabel, codeLabel, duration, tokenSummary, tokenTitle, taskRef, prettyJson, parseTime, plural } from '../lib/format.js';
import { taskApiPath, splitTaskKey } from '../lib/router.js';
import { isAbort } from '../lib/api.js';
import { epicChildren } from './repo.js';

const CHUNK_LIMIT = 256 * 1024;
const TAIL_BYTES = 64 * 1024;
const FOLLOW_MS = 3000;
const TIMELINE_LIMIT = 12;

export function formatBytes(n) {
  if (n == null) return '—';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 102.4) / 10} KB`;
  return `${Math.round(n / (1024 * 104.8576)) / 10} MB`;
}

const TABS = [
  { id: 'message', label: 'Last message', path: 'last_message' },
  { id: 'log', label: 'Agent log', path: 'agent_log' },
  { id: 'prompt', label: 'Prompt', path: 'prompt' },
  { id: 'stderr', label: 'Stderr', path: 'agent_stderr' },
  { id: 'verification', label: 'Verification', path: 'verification' },
  { id: 'grooming', label: 'Grooming', path: null },
];

/**
 * createTaskEvidence({ api, taskKey }) → {
 *   data, error, ensureLoaded(), refresh(change), render({ timelineOpen, outputOpen }), afterRender(), stop()
 * }
 * `api` is a page scope ({ get }). `stop()` pauses Agent log follow when the item is deselected.
 */
export function createTaskEvidence({ api, taskKey }) {
  const params = splitTaskKey(taskKey);
  const st = { data: null, error: null, loading: false, loadedOnce: false };
  const chunks = new Map(); // `${mode}:${path}` → { data, error, loading }
  const logs = new Map(); // path → { items, next_offset, size, usage, loading, error, loaded }
  let followTimer = null;
  let lastLogCount = 0;
  let active = false;
  let opts = { timelineOpen: false, outputOpen: false };

  async function load() {
    if (!params || st.loading) return;
    st.loading = true;
    try {
      st.data = await api.get(taskApiPath(params));
      st.error = null;
    } catch (error) {
      if (isAbort(error)) return;
      st.error = error;
    } finally {
      st.loading = false;
      st.loadedOnce = true;
      requestRender();
    }
  }

  function ensureLoaded() {
    if (!st.loadedOnce && !st.loading) load();
  }

  function refresh(change) {
    if (!params) return;
    if (change && change.repo_id && change.repo_id !== params.repoId) return;
    load();
  }

  // -- selection ------------------------------------------------------------

  const sessions = () => st.data?.sessions ?? [];
  function latestSession() {
    let best = null;
    for (const s of sessions()) if (!best || (parseTime(s.created_at) ?? 0) >= (parseTime(best.created_at) ?? 0)) best = s;
    return best;
  }
  function selectedSession() {
    const id = ui.get(`ev-session:${taskKey}`, null);
    return sessions().find((s) => s.session_id === id) ?? latestSession();
  }
  const currentPaths = () => selectedSession()?.artifacts ?? st.data?.artifacts ?? null;
  const isRunning = () => st.data?.task.lifecycle === 'running';
  const outputOpen = () => ui.get(`open:ev-out:${taskKey}`, opts.outputOpen);

  function availableTabs() {
    const paths = currentPaths();
    const d = st.data;
    return TABS.filter((t) => t.id !== 'grooming' || d?.grooming).map((t) => {
      const path = t.path ? paths?.[t.path] ?? null : null;
      const has = t.id === 'grooming' ? Boolean(d?.grooming) : t.id === 'verification' ? Boolean(path || d?.verification) : Boolean(path);
      return { ...t, disabled: !has, title: has ? undefined : 'Not recorded for this attempt' };
    });
  }

  function currentTab() {
    const tabs = availableTabs();
    const found = tabs.find((t) => t.id === ui.get(`ev-tab:${taskKey}`, null) && !t.disabled);
    if (found) return found;
    const preferred = isRunning() ? ['log', 'message'] : ['message', 'log', 'grooming', 'prompt'];
    for (const id of preferred) {
      const t = tabs.find((x) => x.id === id && !x.disabled);
      if (t) return t;
    }
    return tabs.find((t) => !t.disabled) ?? tabs[0];
  }

  // -- artifact loading -----------------------------------------------------

  async function loadChunk(mode, path, { append = false } = {}) {
    const key = `${mode}:${path}`;
    const entry = chunks.get(key) ?? { data: null, error: null, loading: false };
    if (entry.loading) return;
    entry.loading = true;
    chunks.set(key, entry);
    requestRender();
    try {
      const query = mode === 'tail' ? { path, tail: TAIL_BYTES } : { path, offset: append && entry.data ? entry.data.next_offset : 0, limit: CHUNK_LIMIT };
      const chunk = await api.get('/api/artifact', query);
      entry.data = append && entry.data ? { ...chunk, content: entry.data.content + chunk.content, offset: entry.data.offset } : chunk;
      entry.error = null;
    } catch (error) {
      if (isAbort(error)) return;
      entry.error = error;
    } finally {
      entry.loading = false;
      requestRender();
    }
  }

  async function loadLog(path, { more = false } = {}) {
    const entry = logs.get(path) ?? { items: [], next_offset: 0, size: 0, usage: null, loading: false, error: null, loaded: false, format: null };
    if (entry.loading) return;
    entry.loading = true;
    logs.set(path, entry);
    if (!more) requestRender();
    try {
      const page = await api.get('/api/agent-log', { path, after: more ? entry.next_offset : null });
      const lastIndex = entry.items.length ? entry.items[entry.items.length - 1].index : -1;
      const fresh = more ? page.items.filter((i) => i.index > lastIndex) : page.items;
      entry.items = more ? entry.items.concat(fresh) : fresh;
      entry.next_offset = Math.max(page.next_offset, more ? entry.next_offset : 0);
      entry.size = page.size;
      entry.usage = page.usage ?? entry.usage;
      entry.format = page.provider_format;
      entry.error = null;
      entry.loaded = true;
    } catch (error) {
      if (isAbort(error)) return;
      entry.error = error;
    } finally {
      entry.loading = false;
      requestRender();
    }
  }

  function ensureArtifact() {
    if (!st.data || !outputOpen()) return;
    const t = currentTab();
    const paths = currentPaths();
    if (!t || t.disabled || !t.path) return;
    const path = paths?.[t.path];
    if (!path) return;
    if (t.id === 'log') {
      if (!logs.has(path)) loadLog(path);
    } else {
      const mode = t.id === 'stderr' || t.id === 'verification' ? 'tail' : 'chunk';
      if (!chunks.has(`${mode}:${path}`)) loadChunk(mode, path);
    }
  }

  const followKey = () => `follow:${taskKey}`;

  function updateFollow() {
    const path = currentPaths()?.agent_log;
    const want = active && st.data && isRunning() && outputOpen() && currentTab()?.id === 'log' && path && ui.get(followKey(), true);
    if (want && !followTimer) {
      followTimer = setInterval(() => {
        if (document.hidden) return;
        const p = currentPaths()?.agent_log;
        if (p && logs.get(p)?.loaded) loadLog(p, { more: true });
      }, FOLLOW_MS);
    } else if (!want && followTimer) {
      clearInterval(followTimer);
      followTimer = null;
    }
  }

  function afterRender() {
    const scroller = document.getElementById('agent-log-scroll');
    const path = currentPaths()?.agent_log;
    const count = path ? logs.get(path)?.items.length ?? 0 : 0;
    if (scroller && ui.get(followKey(), true) && isRunning() && count !== lastLogCount) scroller.scrollTop = scroller.scrollHeight;
    lastLogCount = count;
  }

  // -- render ---------------------------------------------------------------

  function render(next = {}) {
    opts = { ...opts, ...next };
    active = true;
    ensureLoaded();
    const d = st.data;
    const pending = !d && !st.error;
    const count = d ? plural(d.timeline.length, 'event') : pending ? 'loading' : null;
    const attempts = d ? sessions().length : 0;
    const nodes = h(
      'section.evidence',
      { key: `evidence:${taskKey}`, 'aria-label': 'Evidence' },
      disclosure(
        `ev-tl:${taskKey}`,
        { summary: ['How it got here', count ? h('span.summary-note', ` · ${count}`) : null], open: opts.timelineOpen, className: 'ev' },
        () => body(() => timelineBody(d)),
      ),
      disclosure(
        `ev-out:${taskKey}`,
        { summary: ['Agent output', h('span.summary-note', d ? (attempts > 1 ? ` · ${attempts} attempts` : isRunning() ? ' · live' : ' · last message') : '')], open: opts.outputOpen, className: 'ev' },
        () => body(() => [attemptPicker(), artifactViewer()]),
      ),
      disclosure(
        `ev-ws:${taskKey}`,
        { summary: 'Workspace and commands', className: 'ev ev-workspace' },
        () => body(() => workspaceBody(d)),
      ),
    );
    ensureArtifact();
    updateFollow();
    requestAnimationFrame(afterRender);
    return nodes;
  }

  function body(fn) {
    if (st.error && !st.data) return errorBlock(st.error, () => load());
    if (!st.data) return loadingBlock(4);
    return h('div.ev-body', fn());
  }

  function timelineBody(d) {
    const newest = ui.get(`tl-newest:${taskKey}`, true);
    const ordered = d.timeline
      .map((e, i) => ({ e, i, t: parseTime(e.at) ?? 0 }))
      .sort((a, b) => (newest ? b.t - a.t || b.i - a.i : a.t - b.t || a.i - b.i))
      .map((x) => x.e);
    const isEpic = Boolean(d.epic && (d.task.kind === 'epic' || d.epic.task_key === d.task.task_key));
    const childOfEpic = d.epic && !isEpic ? d.epic : null;
    const t = d.task;
    const meta = [
      repoChip(t.repo_id),
      t.agent_provider || t.agent_mode ? h('span', agentLabel(t.agent_provider, t.agent_mode)) : null,
      t.attempt != null ? h('span', `attempt ${t.attempt}`) : null,
      parseTime(t.updated_at) != null ? h('span', 'updated ', timeEl(t.updated_at)) : null,
      t.epic_progress ? h('span', `epic ${t.epic_progress}`) : null,
      childOfEpic ? taskLink(childOfEpic.task_key, `Epic ${taskRef(childOfEpic)}`, { title: childOfEpic.title }) : null,
      t.labels.length ? h('span.label-row', t.labels.map((l) => chip(l, { className: 'label' }))) : null,
    ];
    const factCols = [];
    if (d.loop) factCols.push(h('div', { key: 'loop' }, h('h3.mini-title', 'Loop'), loopFacts(d.loop, d.timeline.length > 0)));
    if (d.pull_request) factCols.push(h('div', { key: 'pr' }, h('h3.mini-title', 'Pull request'), prFacts(d.pull_request)));
    return [
      h('p.page-meta', meta),
      t.retry_reason || t.pause_reason
        ? h('p.page-note', t.retry_reason ? [tag('↻', 'Retry', 'warn'), reasonView(t.retry_reason), t.retry_not_before ? h('span.muted', 'next ', timeEl(t.retry_not_before)) : null] : null, t.pause_reason ? [tag('‖', 'Paused', 'warn'), reasonView(t.pause_reason)] : null)
        : null,
      t.last_error ? h('div.last-error', h('h3.mini-title', 'Last error'), longPre(`lasterr:${taskKey}`, t.last_error, { className: 'code error-text' })) : null,
      factCols.length ? h('div.cols-2', factCols) : null,
      isEpic ? h('div', h('h3.mini-title', `Epic children (${d.epic.children.length})`), epicChildren(d.epic)) : null,
      d.timeline.length > 1
        ? h('div.ev-toolbar', h('button.link-button', { type: 'button', 'aria-pressed': newest ? 'true' : 'false', on: { click: () => { ui.set(`tl-newest:${taskKey}`, !newest); requestRender(); } } }, newest ? 'Newest first' : 'Oldest first'))
        : null,
      limited(`tl-${taskKey}`, ordered, TIMELINE_LIMIT, (rows) => timeline(rows, { key: `task-tl-${taskKey}` }), { noun: 'event' }),
    ];
  }

  function attemptPicker() {
    const rows = sessions();
    if (rows.length < 2) return null;
    const selected = selectedSession()?.session_id;
    const select = (id) => { ui.set(`ev-session:${taskKey}`, id === latestSession()?.session_id ? null : id); requestRender(); };
    const ordered = [...rows].sort((a, b) => (parseTime(b.created_at) ?? 0) - (parseTime(a.created_at) ?? 0));
    return h(
      'ul.attempts',
      { 'aria-label': 'Attempts' },
      ordered.map((s) =>
        h(
          'li',
          { key: s.session_id },
          h(
            'button.attempt',
            { type: 'button', 'aria-pressed': s.session_id === selected ? 'true' : 'false', title: `${s.session_id}${s.usage ? `\n${tokenTitle(s.usage)}` : ''}`, on: { click: () => select(s.session_id) } },
            h('span', s.attempt != null ? `Attempt ${s.attempt}` : 'Attempt'),
            h('span.muted', agentLabel(s.provider, s.mode)),
            outcomeTag(s),
            h('span.muted', timeEl(s.created_at)),
          ),
        ),
      ),
    );
  }

  function artifactViewer() {
    const tabs = availableTabs();
    const t = currentTab();
    const key = `art-${taskKey.replace(/[^A-Za-z0-9_-]/g, '-')}`;
    return [
      tabList({ key, label: 'Agent output', tabs, selected: t?.id, onSelect: (id) => { ui.set(`ev-tab:${taskKey}`, id); requestRender(); } }),
      tabPanel(key, t?.id, t ? artifactPanel(t) : emptyBlock('No artifacts')),
    ];
  }

  function artifactPanel(t) {
    const d = st.data;
    const paths = currentPaths();
    if (t.id === 'grooming') return groomingPanel(d.grooming, taskKey);
    const path = t.path ? paths?.[t.path] : null;
    if (t.id === 'verification' && !path && d.verification) return h('pre.code', prettyJson(d.verification));
    if (!path) return emptyBlock('Not recorded for this attempt');
    if (t.id === 'log') return agentLogPanel(path);
    const mode = t.id === 'stderr' || t.id === 'verification' ? 'tail' : 'chunk';
    const entry = chunks.get(`${mode}:${path}`) ?? { data: null, error: null };
    const retry = () => { chunks.delete(`${mode}:${path}`); loadChunk(mode, path); };
    if (entry.error?.status === 404 && !entry.data) return notWritten(retry);
    if (entry.error && !entry.data) return errorBlock(entry.error, retry);
    if (!entry.data) return loadingBlock(4);
    return chunkView(t, mode, path, entry.data, entry);
  }

  function chunkView(t, mode, path, chunk, entry) {
    const content = chunk.content ?? '';
    const reload = h('button.link-button', { type: 'button', disabled: entry.loading || null, on: { click: () => loadChunk(mode, path) } }, entry.loading ? 'Loading…' : 'Reload');
    const meta = h('p.chunk-meta', { title: path }, `${formatBytes(chunk.size)}`, chunk.mtime ? [' · written ', timeEl(chunk.mtime)] : null, reload);
    let content_;
    if (!content.trim()) content_ = emptyBlock('Empty file');
    else if (t.id === 'message' || t.id === 'prompt') content_ = markdownView(content, { className: 'artifact-md' });
    else if (t.id === 'verification') {
      let pretty = content;
      try { pretty = prettyJson(JSON.parse(content)); } catch { /* raw */ }
      content_ = h('pre.code.artifact-raw', pretty);
    } else content_ = h('pre.code.artifact-raw', content);
    const more = mode === 'chunk' && chunk.next_offset < chunk.size
      ? h('button.quiet-button.load-more', { type: 'button', disabled: entry.loading || null, on: { click: () => loadChunk(mode, path, { append: true }) } }, `Load more (${formatBytes(chunk.size - chunk.next_offset)} left)`)
      : null;
    const tailNote = mode === 'tail' && chunk.offset > 0 ? h('p.small.muted', `Showing the last ${formatBytes(chunk.size - chunk.offset)} of ${formatBytes(chunk.size)}.`) : null;
    return [meta, tailNote, content_, more];
  }

  function agentLogPanel(path) {
    const entry = logs.get(path);
    if (!entry || (!entry.loaded && !entry.error)) return loadingBlock(5, 'Loading agent log');
    const retry = () => { logs.delete(path); loadLog(path); };
    if (entry.error?.status === 404 && !entry.loaded) return notWritten(retry);
    if (entry.error && !entry.loaded) return errorBlock(entry.error, retry);
    const following = ui.get(followKey(), true);
    return [
      h(
        'div.log-toolbar',
        { title: path },
        h('span', `${entry.items.length} items · ${formatBytes(entry.next_offset)} of ${formatBytes(entry.size)}`),
        entry.usage ? h('span.num', { title: tokenTitle(entry.usage) }, tokenSummary(entry.usage)) : null,
        isRunning()
          ? h('label.check', h('input', { type: 'checkbox', checked: following, on: { change: (e) => { ui.set(followKey(), e.currentTarget.checked); requestRender(); } } }), ' Follow')
          : null,
      ),
      entry.items.length
        ? h('div.agent-log', { id: 'agent-log-scroll', tabindex: '0', 'aria-label': 'Agent log' }, entry.items.map((item) => logItem(item, taskKey)))
        : emptyBlock('No log items yet'),
      entry.error ? errorBlock(entry.error) : null,
      entry.next_offset < entry.size
        ? h('button.quiet-button.load-more', { type: 'button', disabled: entry.loading || null, on: { click: () => loadLog(path, { more: true }) } }, entry.loading ? 'Loading…' : `Load more (${formatBytes(entry.size - entry.next_offset)} left)`)
        : null,
    ];
  }

  function workspaceBody(d) {
    const t = d.task;
    const c = d.commands ?? {};
    const rows = [
      ['Workspace', t.workspace_path],
      ['Go there', c.cd],
      ['Resume the agent session', c.resume],
      ['Run the agent again', c.exec],
    ].filter(([, v]) => v);
    if (!rows.length && !c.editor_url) return emptyBlock('No workspace recorded for this task');
    return [
      rows.map(([label, value]) => h('div.cmd', { key: label }, h('div.cmd-head', h('h3.mini-title', label), copyButton(value, label)), h('pre.code.cmd-text', value))),
      c.editor_url ? h('p', h('a', { href: c.editor_url }, 'Open the workspace in your editor')) : null,
    ];
  }

  return {
    get data() { return st.data; },
    get error() { return st.error; },
    ensureLoaded,
    refresh,
    render,
    stop() {
      active = false;
      updateFollow();
    },
  };
}

function copyButton(text, label) {
  return h(
    'button.link-button',
    {
      type: 'button',
      'aria-label': `Copy: ${label}`,
      on: {
        async click() {
          const ok = await copyText(text);
          announce(ok ? 'Copied to the clipboard' : 'Could not copy');
        },
      },
    },
    'Copy',
  );
}

function logItem(item, taskKey) {
  const key = `log-${item.index}`;
  const when = item.at ? timeEl(item.at, { className: 'small muted' }) : null;
  const text = item.body ?? item.title;
  switch (item.kind) {
    case 'message':
      return h('div.log-item.log-message', { key }, h('div.log-head', h('span.log-kind', 'Agent'), when), markdownView(text));
    case 'reasoning':
      return h('div.log-item.log-reasoning', { key }, h('div.log-head', h('span.log-kind', 'Reasoning'), when), h('p.reasoning', text));
    case 'command':
    case 'tool': {
      const lines = item.body ? item.body.split('\n').length : 0;
      return h(
        'div.log-item.log-command',
        { key, class: item.status === 'failed' || (item.exit_code != null && item.exit_code !== 0) ? 'failed' : null },
        h('div.log-head', h('span.log-kind', item.kind === 'command' ? 'Command' : 'Tool'), exitTag(item), when),
        h('pre.cmd-line', item.kind === 'command' ? `$ ${item.title}` : item.title),
        item.body ? disclosure(`${key}:${taskKey}:out`, { summary: `Output (${lines} line${lines === 1 ? '' : 's'})`, className: 'log-output' }, () => h('pre.code', item.body)) : null,
      );
    }
    case 'error':
      return h('div.log-item.log-error', { key }, h('div.log-head', levelTag('bad', 'Error'), when), h('p', item.title), item.body && item.body !== item.title ? h('pre.code', item.body) : null);
    case 'thread':
    case 'turn':
      return h('div.log-sep', { key }, h('span', item.title), when);
    default:
      return h('div.log-item.log-raw', { key }, h('div.log-head', h('span.log-kind', 'Event'), when), h('span.mono.small', item.title), item.body ? disclosure(`${key}:${taskKey}:raw`, { summary: 'Details', className: 'log-output' }, () => h('pre.code', item.body)) : null);
  }
}

function exitTag(item) {
  if (item.exit_code != null) return item.exit_code === 0 ? tag('✓', 'exit 0', 'good') : tag('✕', `exit ${item.exit_code}`, 'bad');
  if (item.status === 'in_progress') return tag('◌', 'running', 'accent');
  if (item.status === 'failed') return tag('✕', 'failed', 'bad');
  if (item.status === 'completed') return tag('✓', 'done', 'good');
  return null;
}

function outcomeTag(s) {
  // An attempt whose agent failed and was rescheduled is a failed attempt; "retry wait" describes the task, not this attempt.
  const outcome = s.agent_outcome === 'failed' ? 'failed' : s.workflow_outcome ?? s.agent_outcome;
  if (!outcome) return s.finished_at ? null : runStatusTag('agent-running');
  const map = { completed: 'completed', failed: 'failed', cancelled: 'cancelled', paused: 'paused', 'retry-scheduled': 'retry-wait' };
  return runStatusTag(map[outcome] ?? outcome, { title: `agent: ${s.agent_outcome ?? '—'} · workflow: ${s.workflow_outcome ?? '—'}` });
}

function notWritten(onRetry) {
  return h('p.empty', 'This file has not been written yet. ', h('button.link-button', { type: 'button', on: { click: onRetry } }, 'Check again'));
}

function facts(rows) {
  return h('dl.facts', rows.filter(([, v]) => v != null && v !== false).map(([k, v]) => [h('dt', k), h('dd', v)]));
}

function loopFacts(l, hasHistory) {
  return facts([
    ['Status', [loopStatusTag(l, { hasHistory }), l.enabled ? null : [' ', tag('⊘', 'Disabled', 'neutral')]]],
    ['Every', l.interval_ms != null ? duration(l.interval_ms) : null],
    ['Last run', l.last_finished_at ? timeEl(l.last_finished_at) : l.last_started_at ? timeEl(l.last_started_at) : null],
    ['Next due', l.enabled && l.next_due_at ? timeEl(l.next_due_at) : null],
    ['Last outcome', l.last_outcome ? codeLabel(l.last_outcome) : null],
    ['Paused', l.pause_reason ? reasonView(l.pause_reason) : null],
    ['Last error', l.last_error ? h('span.error-text', l.last_error) : null],
  ]);
}

function prFacts(pr) {
  return facts([
    ['PR', extLink(pr.url, `#${pr.number}${pr.title ? ` ${pr.title}` : ''}`) ?? `#${pr.number}`],
    ['Review', pr.review_labels.length ? h('span', pr.review_labels.map((l) => chip(l.replace(/^symphony-review:/, ''), { title: l }))) : pr.review_claim_status ? codeLabel(pr.review_claim_status) : null],
    ['Feedback', pr.feedback_round != null ? `round ${pr.feedback_round} of ${pr.max_feedback_rounds ?? '?'}` : null],
    ['Merge', pr.merge_blocked_reasons.length ? h('ul.reason-list', pr.merge_blocked_reasons.map((r) => h('li', h('span.glyph.tone-warn', { 'aria-hidden': 'true' }, '▲'), ' ', reasonView(r)))) : null],
    ['Assessed', pr.last_merge_assessment_at ? timeEl(pr.last_merge_assessment_at) : null],
  ]);
}

function groomingPanel(g, taskKey) {
  if (!g) return emptyBlock('No grooming result');
  return [
    facts([
      ['Outcome', g.outcome ? tag('◇', codeLabel(g.outcome), 'review') : null],
      ['Scope', g.scope ? codeLabel(g.scope) : null],
    ]),
    g.summary ? markdownView(g.summary) : null,
    disclosure(`grooming-raw:${taskKey}`, { summary: 'Raw result' }, () => h('pre.code', prettyJson(g.raw))),
  ];
}

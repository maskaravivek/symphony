// Shared view components. Every status is rendered as glyph + text (or glyph
// + screen-reader text with a title), never as color alone.

import { h, sr, ui, disclosure, timeEl, elapsedEl, requestRender } from './dom.js';
import {
  levelMeta, lifecycleMeta, runStatusMeta, attentionLabel, attentionTitle, flagLabel, humanize,
  sortRows, prettyJson, LEVEL_RANK, truncate, splitReason, absTime, agentLabel, taskRef, plural,
} from './format.js';
import { repoHref, taskHref, splitTaskKey } from './router.js';
import { parseMarkdown } from './markdown.js';
import { errorMessage } from './api.js';

// ---------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------

const LEVEL_TONE = { ok: 'good', warn: 'warn', bad: 'bad', unknown: 'neutral' };

/** Level glyph with screen-reader text; pass `label: null` when adjacent text already states the level. */
export function levelGlyph(level, { title, label } = {}) {
  const meta = levelMeta(level);
  const text = label === undefined ? meta.label : label;
  return h('span.glyph', { class: `tone-${LEVEL_TONE[level] ?? 'neutral'}`, title: title ?? text ?? meta.label }, h('span', { 'aria-hidden': 'true' }, meta.glyph), text ? sr(text) : null);
}

/** Small colored dot with screen-reader text. `pulse` marks live activity. */
export function dot(tone, label, { pulse = false, title } = {}) {
  return h('span.dot', { class: [`tone-${tone}`, pulse ? 'pulse' : null], title: title ?? label }, label ? sr(label) : null);
}

/** Glyph + visible text label. */
export function tag(glyph, label, tone, { title, className } = {}) {
  return h('span.tag', { class: [`tone-${tone}`, className], title }, glyph ? h('span.tag-glyph', { 'aria-hidden': 'true' }, glyph) : null, h('span.tag-label', label));
}

export function levelTag(level, label, opts = {}) {
  const meta = levelMeta(level);
  return tag(meta.glyph, label ?? meta.label, LEVEL_TONE[level] ?? 'neutral', opts);
}

export function lifecycleTag(lifecycle, opts) {
  const meta = lifecycleMeta(lifecycle);
  return tag(meta.glyph, meta.label, meta.tone, opts);
}

export function runStatusTag(status, opts) {
  const meta = runStatusMeta(status);
  return tag(meta.glyph, meta.label, meta.tone, opts);
}

/**
 * Loop status that does not claim "Never run" when the loop object (or the
 * timeline) shows earlier runs.
 */
export function loopStatusTag(loop, { hasHistory = false } = {}) {
  if (loop.status !== 'never-run') return runStatusTag(loop.status);
  if (loop.last_started_at || loop.last_finished_at) {
    const known = ['completed', 'failed', 'cancelled', 'paused'];
    if (known.includes(loop.last_outcome)) return runStatusTag(loop.last_outcome, { title: 'Last outcome; no current run state' });
    return tag('○', 'Idle', 'neutral', { title: 'Has run before; no current run state' });
  }
  if (hasHistory) return tag('○', 'No run state', 'neutral', { title: 'Events exist for this loop but no run state was found' });
  return runStatusTag('never-run');
}

// ---------------------------------------------------------------------------
// Links and chips
// ---------------------------------------------------------------------------

export function repoChip(repoId, { link = true } = {}) {
  if (!repoId) return h('span.repo-name.muted', 'global');
  return link
    ? h('a.repo-name', { href: repoHref(repoId), title: `Open ${repoId}` }, repoId)
    : h('span.repo-name', repoId);
}

export function extLink(href, label, { title, className } = {}) {
  if (!href) return null;
  return h('a.ext', { href, target: '_blank', rel: 'noopener noreferrer', title: title ?? href, class: className }, label, h('span.ext-mark', { 'aria-hidden': 'true' }, '↗'), sr('(opens in a new tab)'));
}

export function taskLink(taskKey, label, { className, title } = {}) {
  const href = taskKey ? taskHref(taskKey) : null;
  if (!href) return h('span', { class: className, title }, label);
  return h('a.task-link', { href, class: className, title }, label);
}

export function chip(text, { title, className } = {}) {
  return h('span.chip', { title, class: className }, text);
}

/** Short, comma-free summary of repo flags: "Rate limited · Deferred ×3". */
export function flagSummary(flags, { max = 3 } = {}) {
  const list = flags ?? [];
  if (!list.length) return null;
  const shown = list.slice(0, max).map((f) => {
    const meta = levelMeta(f.level);
    const count = f.count != null && f.count > 1 ? ` ×${f.count}` : '';
    return h('span.flag', { class: `tone-${LEVEL_TONE[f.level] ?? 'neutral'}`, title: f.message }, h('span.flag-glyph', { 'aria-hidden': 'true' }, meta.glyph), ` ${flagLabel(f.kind)}${count}`, sr(`: ${f.message}`));
  });
  const rest = list.length - shown.length;
  return h('span.flag-summary', shown, rest > 0 ? h('span.muted', { title: list.slice(max).map((f) => `${flagLabel(f.kind)}: ${f.message}`).join('\n') }, `+${rest}`) : null);
}

/**
 * Server reason: humanize only a leading enum-like code; everything after the
 * first ":" (or any free text) is shown verbatim, in monospace when it follows a code.
 */
export function reasonView(value, { className } = {}) {
  if (value == null || value === '') return h('span.muted', '—');
  const { label, detail } = splitReason(value);
  return h(
    'span.reason',
    { class: className, title: String(value) },
    label ? h('span.reason-code', label) : null,
    label && detail ? ': ' : null,
    detail ? (label ? h('code.reason-detail', detail) : h('span.reason-free', detail)) : null,
  );
}

// ---------------------------------------------------------------------------
// Sections and states
// ---------------------------------------------------------------------------

export function section({ key, title, count, actions, level = 2, className, description, tone }, ...body) {
  const headingId = `h-${String(key).replace(/[^A-Za-z0-9_-]/g, '-')}`;
  return h(
    'section.section',
    { key, id: `s-${String(key).replace(/[^A-Za-z0-9_-]/g, '-')}`, class: [className, tone ? `section-${tone}` : null], 'aria-labelledby': headingId },
    h(
      'div.section-head',
      h(`h${level}.section-title`, { id: headingId }, title, count != null ? h('span.count', { 'aria-label': `${count} items` }, String(count)) : null),
      description ? h('span.section-desc', description) : null,
      actions ? h('div.section-actions', actions) : null,
    ),
    body,
  );
}

export function loadingBlock(lines = 3, label = 'Loading') {
  return h('div.loading', { role: 'status', 'aria-live': 'polite' }, sr(label), Array.from({ length: lines }, (_, i) => h('span.loading-bar', { style: { width: `${[92, 74, 58, 81][i % 4]}%` } })));
}

export function errorBlock(error, onRetry) {
  return h(
    'div.error-block',
    { role: 'alert' },
    levelGlyph('bad', { label: 'Error' }),
    h('span', errorMessage(error)),
    onRetry ? h('button.quiet-button.small', { type: 'button', on: { click: onRetry } }, 'Retry') : null,
  );
}

export function emptyBlock(text, { tone = 'quiet' } = {}) {
  return h('p.empty', { class: `empty-${tone}` }, text);
}

/**
 * Per-section async state: show loading while nothing is loaded, an error
 * when the first load fails, and keep stale data (with a note) on refresh errors.
 */
export function asyncBody(state, renderData, { lines = 3, onRetry } = {}) {
  if (state.error && state.data == null) return errorBlock(state.error, onRetry);
  if (state.data == null) return loadingBlock(lines);
  return [
    state.error ? h('p.stale-note', levelGlyph('warn'), ` Showing earlier data; refresh failed: ${errorMessage(state.error)}`) : null,
    renderData(state.data),
  ];
}

/** Show the first `limit` rows and a "Show all" toggle for the rest, remembered under `key`. */
export function limited(key, rows, limit, renderRows, { noun = 'item' } = {}) {
  const open = ui.get(`more:${key}`, false);
  const shown = open ? rows : rows.slice(0, limit);
  return [
    renderRows(shown),
    rows.length > limit
      ? h('button.link-button.show-more', { type: 'button', 'aria-expanded': open ? 'true' : 'false', on: { click() { ui.set(`more:${key}`, !open); requestRender(); } } }, open ? 'Show fewer' : `Show all ${plural(rows.length, noun)}`)
      : null,
  ];
}

// ---------------------------------------------------------------------------
// Stats strip
// ---------------------------------------------------------------------------

/** stat({ label, value, tone, onClick, title }) — quiet number + label; `tone` only when it should draw the eye. */
export function stat({ label, value, tone, onClick, title }) {
  const zero = value === 0 || value == null;
  const body = [h('span.stat-value', { class: zero ? 'zero' : null }, value == null ? '—' : String(value)), h('span.stat-label', label)];
  const props = { class: [tone && !zero ? `tone-${tone}` : null], title };
  return onClick ? h('button.stat', { ...props, type: 'button', on: { click: onClick } }, body) : h('span.stat', props, body);
}

/** Scroll a section into view without touching the hash router. */
export function jumpTo(sectionKey) {
  return () => document.getElementById(`s-${String(sectionKey).replace(/[^A-Za-z0-9_-]/g, '-')}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

export function statStrip(...stats) {
  return h('div.stats', { role: 'list', 'aria-label': 'Summary' }, stats.filter(Boolean).map((s) => h('span', { role: 'listitem' }, s)));
}

// ---------------------------------------------------------------------------
// Rows (tasks, attention)
// ---------------------------------------------------------------------------

/**
 * row({ key, href, lead, repo, ref, title, titleHref, side, sub, tone })
 * A single scan line: [lead] repo #ref Title ............ side
 *                                   sub (one muted line)
 */
export function row({ key, lead, repo, ref, title, titleHref, side, sub, tone, className, showRepo = true }) {
  return h(
    'li.row',
    { key, class: [tone ? `row-${tone}` : null, className] },
    h(
      'div.row-main',
      lead ? h('span.row-lead', lead) : null,
      showRepo && repo ? h('span.row-repo', repoChip(repo)) : null,
      h(
        'span.row-text',
        { title: typeof title === 'string' ? title : null },
        ref ? [titleHref ? h('a.row-ref', { href: titleHref }, ref) : h('span.row-ref', ref), ' '] : null,
        titleHref ? h('a.row-title', { href: titleHref }, title) : h('span.row-title', title),
      ),
    ),
    side ? h('div.row-side', side) : null,
    sub ? h('div.row-sub', sub) : null,
  );
}

export function rowList(rows, { label } = {}) {
  return h('ul.rows', { 'aria-label': label }, rows);
}

function titleOf(task) {
  return task.title ?? task.issue_identifier ?? task.loop_id ?? task.task_key;
}

/** Running task from OverviewState.running (or a TaskSummary with lifecycle "running"). */
export function runningRow(r, { showRepo = true, stalled = false, generatedAt } = {}) {
  const start = r.started_at ?? (r.elapsed_ms != null && generatedAt ? new Date(Date.parse(generatedAt) - r.elapsed_ms).toISOString() : null);
  const status = r.status && r.status !== 'agent-running' ? runStatusMeta(r.status).label.toLowerCase() : null;
  const what = [agentLabel(r.agent_provider, r.agent_mode), r.attempt != null && r.attempt > 1 ? `attempt ${r.attempt}` : null, status].filter(Boolean).join(' · ');
  return row({
    key: r.task_key,
    lead: dot(stalled ? 'warn' : 'accent', stalled ? 'Stalled' : 'Running', { pulse: !stalled }),
    repo: r.repo_id,
    showRepo,
    ref: taskRef(r),
    title: titleOf(r),
    titleHref: taskHref(r.task_key),
    tone: stalled ? 'warn' : null,
    side: [
      stalled ? tag('▲', 'Stalled', 'warn', { title: 'No agent activity for longer than the stale threshold' }) : null,
      start ? h('span.row-when', { title: `Started ${absTime(start)}` }, elapsedEl(start)) : null,
    ],
    sub: [
      h('span.row-what', what),
      r.last_activity
        ? [h('span.sep', '·'), h('span.row-activity.mono', { title: r.last_activity }, r.last_activity), r.last_activity_at ? h('span.row-activity-at', timeEl(r.last_activity_at)) : null]
        : r.last_error ? [h('span.sep', '·'), h('span.row-activity.tone-text-bad', { title: r.last_error }, r.last_error)] : null,
    ],
  });
}

/** Queued or retrying TaskSummary. */
export function upcomingRow(t, { showRepo = true } = {}) {
  const retrying = t.lifecycle === 'retrying';
  return row({
    key: t.task_key,
    lead: dot(retrying ? 'warn' : 'neutral', retrying ? 'Retrying' : 'Queued'),
    repo: t.repo_id,
    showRepo,
    ref: taskRef(t),
    title: titleOf(t),
    titleHref: taskHref(t.task_key),
    side: retrying
      ? h('span.row-when', { title: t.retry_not_before ? `Next attempt ${absTime(t.retry_not_before)}` : null }, 'retry ', timeEl(t.retry_not_before), t.attempt != null ? h('span.muted', ` · attempt ${t.attempt + 1}`) : null)
      : h('span.row-when.muted', 'queued ', timeEl(t.updated_at)),
    sub: retrying && (t.retry_reason || t.last_error) ? reasonView(t.retry_reason ?? t.last_error) : t.epic_progress ? h('span.muted', `epic ${t.epic_progress}`) : null,
  });
}

/** Closed TaskSummary. */
export function doneRow(t, { showRepo = true } = {}) {
  return row({
    key: t.task_key,
    lead: dot('good', 'Done'),
    repo: t.repo_id,
    showRepo,
    ref: taskRef(t),
    title: titleOf(t),
    titleHref: taskHref(t.task_key),
    side: [
      t.pr_number != null ? extLink(t.pr_url, `PR #${t.pr_number}`, { className: 'row-pr' }) : null,
      h('span.row-when.muted', timeEl(t.updated_at)),
    ],
  });
}

/** Any TaskSummary with its lifecycle pill (repo page catch-all). */
export function taskRow(t, { showRepo = false } = {}) {
  return row({
    key: t.task_key,
    lead: lifecycleTag(t.lifecycle, { className: 'small' }),
    repo: t.repo_id,
    showRepo,
    ref: taskRef(t),
    title: titleOf(t),
    titleHref: taskHref(t.task_key),
    side: [t.pr_number != null ? extLink(t.pr_url, `PR #${t.pr_number}`, { className: 'row-pr' }) : null, h('span.row-when.muted', timeEl(t.updated_at))],
    sub: t.last_error ? h('span.tone-text-bad', { title: t.last_error }, truncate(t.last_error, 160)) : null,
  });
}

// ---------------------------------------------------------------------------
// Attention
// ---------------------------------------------------------------------------

export function attentionRow(item, { key = 'att', showRepo = true } = {}) {
  const { title, note } = attentionTitle(item);
  // Some producers already prefix the title with the issue ref; do not repeat it.
  const ref = item.issue_number != null && !title.startsWith(`#${item.issue_number}`) && !/^PR #/.test(title) ? `#${item.issue_number}` : null;
  const expandKey = `expand:${key}:${item.id}`;
  const expanded = ui.get(expandKey, false);
  const detail = [note, item.detail].filter(Boolean).join(' · ');
  const canExpand = detail.length > 90;
  const tone = LEVEL_TONE[item.level] ?? 'neutral';
  return row({
    key: item.id,
    className: ['att-row', expanded ? 'expanded' : null],
    tone: item.level === 'bad' ? 'bad' : null,
    lead: tag(null, attentionLabel(item.reason), tone, { className: 'pill' }),
    repo: item.repo_id,
    showRepo,
    ref,
    title,
    titleHref: item.task_key ? taskHref(item.task_key) : null,
    side: [
      item.pr_url ? extLink(item.pr_url, `PR #${item.pr_number ?? ''}`.trim(), { className: 'row-pr' }) : item.issue_url && !item.task_key ? extLink(item.issue_url, 'Issue', { className: 'row-pr' }) : null,
      item.since ? h('span.row-when.muted', timeEl(item.since)) : null,
    ],
    sub: detail
      ? [
          h('span.att-detail', { class: expanded ? 'full' : null, title: expanded ? null : detail }, detail),
          canExpand
            ? h('button.link-button', { type: 'button', 'aria-expanded': expanded ? 'true' : 'false', on: { click() { ui.set(expandKey, !expanded); requestRender(); } } }, expanded ? 'less' : 'more')
            : null,
        ]
      : null,
  });
}

export function attentionRows(items, { key = 'att', showRepo = true, empty = 'Nothing here' } = {}) {
  if (!items.length) return emptyBlock(empty, { tone: 'calm' });
  return rowList(items.map((item) => attentionRow(item, { key, showRepo })));
}

/** One quiet line per capacity/limit notice. */
export function noticeList(items, { showRepo = true } = {}) {
  if (!items.length) return null;
  return h(
    'ul.notices',
    { 'aria-label': 'Capacity and limits' },
    items.map((item) => {
      const { title } = attentionTitle(item);
      const text = showRepo || !item.repo_id ? title : title.replace(new RegExp(`^${item.repo_id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:\\s*`), '');
      return h(
        'li.notice',
        { key: item.id },
        levelGlyph(item.level, { label: null }),
        h('span.notice-text', text.charAt(0).toUpperCase() + text.slice(1)),
        item.detail ? h('span.notice-detail', { title: item.detail }, item.detail) : null,
        item.since ? h('span.row-when.muted', timeEl(item.since)) : null,
      );
    }),
  );
}

// ---------------------------------------------------------------------------
// Tables (history page)
// ---------------------------------------------------------------------------

/**
 * dataTable({ key, label, columns, rows, rowKey, rowHref, empty, rowClass })
 * column: { id, label, cell(row), sort?(row), className, optional, title }
 */
export function dataTable({ key, label, caption, columns, rows, rowKey, rowHref, empty = 'Nothing here', rowClass, navigate }) {
  const sort = ui.get(`sort:${key}`, null);
  let sorted = rows;
  if (sort) {
    const column = columns.find((c) => c.id === sort.id);
    if (column?.sort) sorted = sortRows(rows, column.sort, sort.dir);
  }
  const header = h(
    'tr',
    columns.map((column) => {
      const active = sort && sort.id === column.id;
      const ariaSort = active ? (sort.dir === 1 ? 'ascending' : 'descending') : column.sort ? 'none' : null;
      const content = column.sort
        ? h(
            'button.sort-button',
            {
              type: 'button',
              title: `Sort by ${column.label}`,
              on: {
                click() {
                  const current = ui.get(`sort:${key}`, null);
                  let next;
                  if (!current || current.id !== column.id) next = { id: column.id, dir: 1 };
                  else if (current.dir === 1) next = { id: column.id, dir: -1 };
                  else next = null;
                  ui.set(`sort:${key}`, next);
                  requestRender();
                },
              },
            },
            column.label,
            h('span.sort-mark', { 'aria-hidden': 'true' }, active ? (sort.dir === 1 ? '↑' : '↓') : '↕'),
          )
        : column.label;
      return h('th', { scope: 'col', class: [column.className, column.optional ? 'col-opt' : null], 'aria-sort': ariaSort, title: column.title }, content);
    }),
  );
  const body = sorted.length
    ? sorted.map((row) => {
        const href = rowHref ? rowHref(row) : null;
        return h(
          'tr',
          {
            key: rowKey(row),
            class: [href ? 'row-link' : null, rowClass ? rowClass(row) : null],
            on: href && navigate
              ? {
                  click(event) {
                    if (event.target.closest('a, button, summary, input, select, details')) return;
                    if (window.getSelection()?.toString()) return;
                    navigate(href);
                  },
                }
              : null,
          },
          columns.map((column, i) =>
            h(i === 0 ? 'th' : 'td', { scope: i === 0 ? 'row' : null, class: [column.className, column.optional ? 'col-opt' : null] }, column.cell(row)),
          ),
        );
      })
    : [h('tr', h('td.table-empty', { colspan: String(columns.length) }, empty))];
  return h(
    'div.table-wrap',
    { key: `tw-${key}` },
    h('table.data', { 'aria-label': caption ? null : label }, caption ? h('caption.sr-only', caption) : null, h('thead', header), h('tbody', body)),
  );
}

export function num(value, { zeroQuiet = true } = {}) {
  if (value == null) return h('span.num.muted', '—');
  return h('span.num', { class: zeroQuiet && value === 0 ? 'zero' : null }, String(value));
}

// ---------------------------------------------------------------------------
// Timeline (TimelineEntry and EpisodeEventSummary)
// ---------------------------------------------------------------------------

export function timelineKey(entry, index, seen) {
  if (entry.sequence != null) return `seq-${entry.sequence}`;
  const base = `${entry.at ?? entry.created_at}|${entry.event}`;
  const n = (seen.get(base) ?? 0) + 1;
  seen.set(base, n);
  return n > 1 ? `${base}|${n}` : base;
}

/** "×N" marker for collapsed repeats (TimelineEntry and EpisodeEventSummary). */
export function repeatTag(entry) {
  const n = entry.repeat_count;
  if (!n || n <= 1) return null;
  const since = absTime(entry.first_at);
  return h('span.chip.repeat', { title: `Repeated ${n} times${since ? ` since ${since}` : ''}` }, `×${n}`, h('span.sr-only', ` (repeated ${n} times)`));
}

function taskKeyLabel(entry) {
  if (entry.issue_number != null) return `#${entry.issue_number}`;
  const parts = splitTaskKey(entry.task_key);
  return parts?.loopId ? `loop ${parts.loopId}` : 'task';
}

export function timeline(entries, { key = 'timeline', showRepo = false, showTask = showRepo, empty = 'No events recorded yet' } = {}) {
  if (!entries.length) return emptyBlock(empty);
  const seen = new Map();
  return h(
    'ol.timeline',
    entries.map((entry, index) => {
      const id = timelineKey(entry, index, seen);
      const at = entry.at ?? entry.created_at;
      const payload = entry.payload ?? {};
      const hasPayload = Object.keys(payload).length > 0;
      return h(
        'li.tl-item',
        { key: id, class: `lvl-${entry.level}` },
        h('span.tl-glyph', levelGlyph(entry.level)),
        h(
          'div.tl-body',
          h(
            'div.tl-line',
            h('span.tl-summary', entry.summary || humanize(entry.event)),
            repeatTag(entry),
            showRepo ? repoChip(entry.repo_id) : null,
            showTask && entry.task_key ? taskLink(entry.task_key, taskKeyLabel(entry), { className: 'small' }) : null,
            showTask && entry.pr_number != null ? h('span.small.muted', `PR #${entry.pr_number}`) : null,
          ),
          h(
            'div.tl-meta',
            timeEl(at, { className: 'small muted' }),
            h('code.tl-event', { title: 'Event' }, entry.event),
            hasPayload ? disclosure(`${key}:payload:${id}`, { summary: 'details', className: 'payload' }, () => h('pre.code', prettyJson(payload))) : null,
          ),
        ),
      );
    }),
  );
}

// ---------------------------------------------------------------------------
// Small visuals
// ---------------------------------------------------------------------------

export function meter(value, max, { label } = {}) {
  const pct = max > 0 ? Math.max(0, Math.min(100, (value / max) * 100)) : 0;
  return h(
    'span.meter-wrap',
    h('span.meter', { role: 'meter', 'aria-valuemin': '0', 'aria-valuemax': String(max), 'aria-valuenow': String(value), 'aria-label': label ?? `${value} of ${max}` }, h('span.meter-fill', { style: { width: `${pct}%` } })),
    h('span.num.small.muted', `${value}/${max}`),
  );
}

const SVG = 'http://www.w3.org/2000/svg';
function svg(tag, attrs = {}, ...children) {
  const el = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) if (v != null) el.setAttribute(k, String(v));
  for (const c of children.flat()) if (c) el.appendChild(c);
  return el;
}

/** Tiny line of values (e.g. merged per week). Purely informational. */
export function sparkline(values, { label, width = 96, height = 24 } = {}) {
  const n = values.length;
  if (!n) return null;
  const max = Math.max(1, ...values);
  const step = n > 1 ? (width - 4) / (n - 1) : 0;
  const pts = values.map((v, i) => [2 + i * step, height - 3 - (v / max) * (height - 6)]);
  const d = pts.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)} ${y.toFixed(1)}`).join(' ');
  return svg(
    'svg',
    { class: 'spark', width, height, viewBox: `0 0 ${width} ${height}`, role: 'img', 'aria-label': label ?? values.join(', ') },
    svg('title', {}, document.createTextNode(label ?? values.join(', '))),
    svg('line', { x1: 2, x2: width - 2, y1: height - 3, y2: height - 3, class: 'spark-base' }),
    svg('path', { d, class: 'spark-line' }),
    ...pts.map(([x, y]) => svg('circle', { cx: x.toFixed(1), cy: y.toFixed(1), r: 1.8, class: 'spark-dot' })),
  );
}

// ---------------------------------------------------------------------------
// Markdown and preformatted text
// ---------------------------------------------------------------------------

function inlineNodes(nodes) {
  return nodes.map((n) => {
    if (n.type === 'text') return n.text;
    if (n.type === 'code') return h('code', n.text);
    if (n.type === 'strong') return h('strong', inlineNodes(n.children));
    if (n.type === 'em') return h('em', inlineNodes(n.children));
    if (n.type === 'link') return h('a', { href: n.href, target: '_blank', rel: 'noopener noreferrer' }, inlineNodes(n.children));
    return '';
  });
}

export function markdownView(text, { className } = {}) {
  const blocks = parseMarkdown(text);
  if (!blocks.length) return emptyBlock('Empty');
  return h(
    'div.md',
    { class: className },
    blocks.map((b) => {
      switch (b.type) {
        case 'heading': return h(`h${Math.min(6, b.level + 2)}`, { class: `md-h${b.level}` }, inlineNodes(b.inline));
        case 'paragraph': return h('p', inlineNodes(b.inline));
        case 'quote': return h('blockquote', inlineNodes(b.inline));
        case 'rule': return h('hr');
        case 'code': return h('pre.code', { 'data-lang': b.lang }, h('code', b.text));
        case 'list': return h(b.ordered ? 'ol' : 'ul', { start: b.ordered && b.start !== 1 ? String(b.start) : null }, b.items.map((item) => h('li', { class: item.depth ? `depth-${item.depth}` : null }, inlineNodes(item.inline))));
        default: return null;
      }
    }),
  );
}

/** Preformatted text, collapsed behind a disclosure when long. */
export function longPre(key, text, { className = 'code', maxLines = 12, summary = 'Show full text' } = {}) {
  const s = String(text ?? '');
  const lines = s.split('\n');
  if (lines.length <= maxLines && s.length <= 900) return h('pre', { class: className }, s);
  const preview = truncate(lines.slice(0, Math.min(maxLines, 6)).join('\n'), 600);
  const open = ui.get(`open:${key}`, false);
  return h(
    'div.long-pre',
    { key },
    open ? null : h('pre', { class: className }, preview),
    disclosure(key, { summary: open ? 'Show less' : `${summary} (${lines.length} lines)` }, () => h('pre', { class: className }, s)),
  );
}

// ---------------------------------------------------------------------------
// Tabs (ARIA tablist with arrow-key support)
// ---------------------------------------------------------------------------

export function tabList({ key, label, tabs, selected, onSelect }) {
  return h(
    'div.tabs',
    { role: 'tablist', 'aria-label': label, key },
    tabs.map((t) =>
      h(
        'button.tab',
        {
          type: 'button',
          role: 'tab',
          id: `tab-${key}-${t.id}`,
          'aria-selected': t.id === selected ? 'true' : 'false',
          'aria-controls': `panel-${key}`,
          tabindex: t.id === selected ? '0' : '-1',
          disabled: t.disabled || null,
          title: t.title,
          on: {
            click() { onSelect(t.id); },
            keydown(event) {
              const enabled = tabs.filter((x) => !x.disabled);
              const i = enabled.findIndex((x) => x.id === t.id);
              let next = null;
              if (event.key === 'ArrowRight') next = enabled[(i + 1) % enabled.length];
              else if (event.key === 'ArrowLeft') next = enabled[(i - 1 + enabled.length) % enabled.length];
              else if (event.key === 'Home') next = enabled[0];
              else if (event.key === 'End') next = enabled[enabled.length - 1];
              if (!next) return;
              event.preventDefault();
              onSelect(next.id);
              requestAnimationFrame(() => document.getElementById(`tab-${key}-${next.id}`)?.focus());
            },
          },
        },
        t.label,
        t.count != null ? h('span.count', String(t.count)) : null,
      ),
    ),
  );
}

export function tabPanel(key, selected, ...children) {
  return h('div.tab-panel', { role: 'tabpanel', id: `panel-${key}`, 'aria-labelledby': `tab-${key}-${selected}`, tabindex: '0' }, children);
}

// ---------------------------------------------------------------------------
// Form controls
// ---------------------------------------------------------------------------

export function field(label, control, { className } = {}) {
  return h('label.field', { class: className }, h('span.field-label', label), control);
}

export function selectControl({ value, options, onChange, label, id }) {
  return h(
    'select.control',
    { id, 'aria-label': label, value, on: { change(event) { onChange(event.currentTarget.value); } } },
    options.map((o) => h('option', { value: o.value, selected: String(o.value) === String(value) }, o.label)),
  );
}

export function searchControl({ value, placeholder, onInput, label, id }) {
  return h('input.control.search', {
    id,
    type: 'search',
    value: value ?? '',
    placeholder,
    'aria-label': label,
    autocomplete: 'off',
    spellcheck: 'false',
    'data-page-search': '',
    on: { input(event) { onInput(event.currentTarget.value); } },
  });
}

/** Compact toolbar: search box plus optional select, no field labels (aria-labels carry them). */
export function toolbar({ search, select, extra, label = 'Filter' }) {
  return h('div.toolbar', { role: 'search', 'aria-label': label }, search, select, extra);
}

export { LEVEL_RANK, LEVEL_TONE };

// Overview: what is waiting on me, what is stuck, what is in progress, what is
// next, what got done. Repositories, scheduled loops and epics sit in a side rail.

import { h, timeEl } from '../lib/dom.js';
import {
  section, asyncBody, attentionRows, noticeList, rowList, runningRow, upcomingRow, doneRow, stat, statStrip, jumpTo,
  searchControl, selectControl, toolbar, emptyBlock, limited, dot, flagSummary, meter, taskLink, repoChip,
} from '../lib/components.js';
import { matchesQuery, attentionLabel, attentionGroup, taskRef, isPollStale, duration, parseTime, absTime, codeLabel } from '../lib/format.js';
import { repoHref } from '../lib/router.js';
import { isAbort } from '../lib/api.js';

const LIST_LIMIT = 8;
const LEVEL_TONE = { ok: 'good', warn: 'warn', bad: 'bad', unknown: 'neutral' };

export function filterOverview(data, { q = '', repo = '' } = {}) {
  const repoOk = (id) => !repo || id === repo;
  const taskMatch = (t) => repoOk(t.repo_id) && matchesQuery([t.repo_id, t.issue_number, t.issue_identifier, t.loop_id, t.title, t.agent_provider, t.agent_mode, t.kind, t.labels], q);
  const attention = data.attention.filter((a) =>
    (a.repo_id == null || repoOk(a.repo_id)) &&
    matchesQuery([a.repo_id, a.issue_number, a.title, a.detail, attentionLabel(a.reason), a.reason, a.pr_number], q));
  const running = data.running.filter(taskMatch);
  const upcoming = (data.upcoming ?? []).filter(taskMatch);
  const done = (data.recent_done ?? []).filter(taskMatch);
  const touched = new Set([...attention.map((a) => a.repo_id), ...running.map((r) => r.repo_id)]);
  const repos = data.repos.filter((r) =>
    repoOk(r.repo_id) &&
    (!q.trim() || touched.has(r.repo_id) || matchesQuery([r.repo_id, r.owner, r.repo, r.owner && r.repo ? `${r.owner}/${r.repo}` : null], q)));
  const epics = data.epics.filter((e) => repoOk(e.repo_id) && matchesQuery([e.repo_id, e.issue_number, e.issue_identifier, e.title], q));
  const loops = (data.loops ?? []).filter((l) => repoOk(l.repo_id) && matchesQuery([l.repo_id, l.loop_id, l.status, l.last_outcome, 'loop'], q));
  return { attention, running, upcoming, done, repos, epics, loops };
}

/** Status dot tone and one-line state for a scheduled loop. */
export function loopState(l) {
  if (l.status === 'paused') return { tone: 'warn', label: 'waiting for your answer', pulse: false };
  if (l.status === 'failed') return { tone: 'bad', label: 'last run failed', pulse: false };
  if (l.status === 'retry-wait') return { tone: 'warn', label: `retrying${l.attempt != null ? ` · attempt ${l.attempt + 1}` : ''}`, pulse: false };
  if (['preparing', 'reserved', 'agent-running', 'finalizing', 'running'].includes(l.status)) return { tone: 'accent', label: 'running now', pulse: true };
  if (l.status === 'never-run' && !l.last_started_at) return { tone: 'neutral', label: 'never run', pulse: false };
  return { tone: 'neutral', label: null, pulse: false };
}

/** Split attention items into what a person must do, what is stuck, and quiet capacity notices. */
export function groupAttention(items) {
  const groups = { you: [], stuck: [], limits: [] };
  for (const item of items) groups[attentionGroup(item.reason)].push(item);
  return groups;
}

export function createOverviewPage(ctx) {
  ctx.setTitle('Overview');

  async function refresh() {
    try {
      await ctx.loadOverview();
    } catch (error) {
      if (isAbort(error)) return;
    }
    render();
  }

  function filters(data) {
    const q = ctx.query.q ?? '';
    const repo = ctx.query.repo ?? '';
    const repoOptions = [{ value: '', label: 'All repositories' }, ...(data?.repos ?? []).map((r) => ({ value: r.repo_id, label: r.repo_id }))];
    return toolbar({
      label: 'Filter overview',
      search: searchControl({ id: 'overview-search', value: q, placeholder: 'Search  /', label: 'Search attention, work and repositories', onInput: (v) => ctx.setQuery({ q: v }) }),
      select: selectControl({ id: 'overview-repo', value: repo, options: repoOptions, label: 'Repository filter', onChange: (v) => ctx.setQuery({ repo: v }) }),
      extra: q || repo ? h('button.link-button', { type: 'button', on: { click: () => ctx.setQuery({ q: '', repo: '' }) } }, 'Clear') : null,
    });
  }

  function render() {
    const data = ctx.overview;
    const error = ctx.overviewError;
    const view = data ? filterOverview(data, { q: ctx.query.q ?? '', repo: ctx.query.repo ?? '' }) : null;
    const groups = view ? groupAttention(view.attention) : null;
    const stalled = new Set((view?.attention ?? []).filter((a) => a.reason === 'stale_run').map((a) => a.task_key));
    const sub = (fn, lines) => asyncBody({ data: view, error }, fn, { onRetry: refresh, lines });

    ctx.draw(
      h('h1.sr-only', 'Overview'),
      h('div.page-top', stats(view, groups), filters(data)),
      h(
        'div.overview-grid',
        h(
          'div.overview-main',
          section(
            { key: 'you', title: 'Waiting on you', count: groups ? groups.you.length : null, tone: groups?.you.length ? 'you' : null },
            sub(() => attentionRows(groups.you, { key: 'ov-you', empty: 'Nothing is waiting on you' })),
          ),
          groups && (groups.stuck.length || groups.limits.length)
            ? section(
                { key: 'stuck', title: 'Stuck or failed', count: groups.stuck.length, tone: groups.stuck.length ? 'stuck' : null },
                groups.stuck.length ? attentionRows(groups.stuck, { key: 'ov-stuck' }) : null,
                noticeList(groups.limits),
              )
            : null,
          section(
            { key: 'running', title: 'In progress', count: view ? view.running.length : null },
            sub((v) => (v.running.length ? rowList(v.running.map((r) => runningRow(r, { stalled: stalled.has(r.task_key), generatedAt: data.generated_at })), { label: 'Running tasks' }) : emptyBlock('No agents running'))),
          ),
          section(
            { key: 'upcoming', title: 'Up next', count: view ? view.upcoming.length : null },
            sub((v) => (v.upcoming.length ? limited('ov-upcoming', v.upcoming, LIST_LIMIT, (rows) => rowList(rows.map((t) => upcomingRow(t)), { label: 'Upcoming tasks' }), { noun: 'task' }) : emptyBlock('Nothing queued'))),
          ),
          section(
            { key: 'done', title: 'Done', count: view ? view.done.length : null, description: 'last 7 days' },
            sub((v) => (v.done.length ? limited('ov-done', v.done, LIST_LIMIT, (rows) => rowList(rows.map((t) => doneRow(t)), { label: 'Finished tasks' }), { noun: 'task' }) : emptyBlock('Nothing finished in the last 7 days'))),
          ),
        ),
        h(
          'div.overview-side',
          section(
            { key: 'repos', title: 'Repositories', count: view ? view.repos.length : null },
            sub((v) => repoList(v.repos, data.orchestrator.polling_interval_ms), 6),
          ),
          view && view.loops.length
            ? section({ key: 'scheduled', title: 'Scheduled', count: view.loops.length }, limited('ov-loops', view.loops, 6, loopList, { noun: 'loop' }))
            : null,
          view && view.epics.length
            ? section({ key: 'epics', title: 'Epics', count: view.epics.length }, epicRows(view.epics))
            : null,
        ),
      ),
    );
  }

  return { refresh, render, onOverview: render };
}

function stats(view, groups) {
  if (!view) return h('div.stats');
  return statStrip(
    stat({ label: 'in progress', value: view.running.length, onClick: jumpTo('running') }),
    stat({ label: 'up next', value: view.upcoming.length, onClick: jumpTo('upcoming') }),
    stat({ label: 'waiting on you', value: groups.you.length, tone: 'warn', onClick: jumpTo('you') }),
    stat({ label: 'stuck or failed', value: groups.stuck.length, tone: 'bad', onClick: jumpTo('stuck') }),
    stat({ label: 'done this week', value: view.done.length, onClick: jumpTo('done') }),
  );
}

function repoList(repos, pollMs) {
  if (!repos.length) return emptyBlock('No repositories match');
  return h(
    'ul.repo-list',
    repos.map((r) => {
      const next = r.counts.queued + r.counts.retrying;
      const stale = isPollStale(r, pollMs);
      return h(
        'li.repo-row',
        { key: r.repo_id, class: r.enabled ? null : 'disabled' },
        dot(r.enabled ? LEVEL_TONE[r.level] ?? 'neutral' : 'neutral', r.enabled ? `Health: ${r.level}` : 'Disabled'),
        h('a.repo-row-name', { href: repoHref(r.repo_id) }, r.repo_id),
        r.enabled
          ? h(
              'span.repo-row-counts',
              { title: `${r.capacity.running} of ${r.capacity.max_concurrent_agents} agents running · ${r.counts.queued} queued · ${r.counts.retrying} retrying` },
              h('b', { class: r.capacity.running ? null : 'quiet' }, String(r.capacity.running)), h('span.quiet', `/${r.capacity.max_concurrent_agents}`),
              ' running', next ? [h('span.sep', '·'), `${next} next`] : null,
            )
          : h('span.repo-row-counts.quiet', 'disabled'),
        r.enabled && (r.flags.length || stale)
          ? h('span.repo-row-flags', flagSummary(stale && !r.flags.some((f) => f.kind === 'stale_poll' || f.kind === 'no_heartbeat') ? [{ kind: 'stale_poll', level: 'warn', message: 'Last poll is older than expected' }, ...r.flags] : r.flags))
          : null,
      );
    }),
  );
}

/** Compact side-rail list of enabled loops: when each next runs, how often, and its last outcome. */
export function loopList(loops, { showRepo = true, now = Date.now() } = {}) {
  if (!loops.length) return emptyBlock('No loops scheduled');
  return h(
    'ul.loop-list',
    { 'aria-label': 'Scheduled loops' },
    loops.map((l) => {
      const state = loopState(l);
      const dueMs = parseTime(l.next_due_at);
      const running = state.pulse;
      const overdue = !running && dueMs != null && dueMs <= now;
      return h(
        'li.loop-item',
        { key: l.task_key },
        dot(state.tone, state.label ?? 'Scheduled', { pulse: state.pulse }),
        taskLink(l.task_key, l.loop_id, { className: 'loop-item-name', title: `Open loop ${l.loop_id}` }),
        running
          ? h('span.loop-item-when', { title: l.next_due_at ? `Next run due ${absTime(l.next_due_at)}` : null }, 'running')
          : overdue
            ? h('span.loop-item-when.tone-text-warn', { title: `Was due ${absTime(l.next_due_at)}; waits for a free agent slot` }, 'due now')
            : dueMs != null
              ? timeEl(l.next_due_at, { className: 'loop-item-when' })
              : l.status === 'paused'
                ? h('span.loop-item-when.muted', { title: 'Will not run again until its question is answered' }, 'paused')
                : l.status === 'failed'
                  ? h('span.loop-item-when.muted', { title: 'Will not run again until it is resumed' }, 'stopped')
                  : h('span.loop-item-when.muted', 'no schedule'),
        h(
          'span.loop-item-meta',
          showRepo ? [repoChip(l.repo_id), h('span.sep', '·')] : null,
          l.interval_ms != null ? `every ${duration(l.interval_ms)}` : 'no interval',
          state.label
            ? [h('span.sep', '·'), h('span', { class: state.tone === 'bad' ? 'tone-text-bad' : state.tone === 'warn' ? 'tone-text-warn' : null }, state.label)]
            : l.last_outcome
              ? [h('span.sep', '·'), `last run ${codeLabel(l.last_outcome).toLowerCase()} `, timeEl(l.last_finished_at ?? l.last_started_at)]
              : null,
        ),
      );
    }),
  );
}

export function epicRows(epics, { showRepo = true } = {}) {
  if (!epics.length) return emptyBlock('No coordinating epics');
  return h(
    'ul.epic-list',
    epics.map((e) =>
      h(
        'li.epic-row',
        { key: e.task_key },
        h('span.epic-title', taskLink(e.task_key, [h('span.ref', taskRef(e)), ' ', e.title], { title: e.title })),
        meter(e.terminal_children, e.total_children, { label: `${e.terminal_children} of ${e.total_children} children done` }),
        showRepo ? h('span.epic-repo', repoChip(e.repo_id)) : null,
      ),
    ),
  );
}

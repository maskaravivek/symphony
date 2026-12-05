// Repo detail: the overview's questions scoped to one repository, plus its
// loops, pull requests and epics.

import { h, timeEl, disclosure } from '../lib/dom.js';
import {
  section, asyncBody, attentionRows, noticeList, rowList, row, runningRow, upcomingRow, doneRow, taskRow, levelTag, dot, tag,
  loopStatusTag, reasonView, lifecycleTag, extLink, chip, emptyBlock, meter, searchControl, toolbar, errorBlock, limited, taskLink,
} from '../lib/components.js';
import { flagLabel, codeLabel, duration, matchesQuery, lifecycleMeta, truncate, isPollStale, taskRef, plural, attentionGroup } from '../lib/format.js';
import { taskHref } from '../lib/router.js';
import { isAbort } from '../lib/api.js';

const LIST_LIMIT = 10;
const LEVEL_TONE = { ok: 'good', warn: 'warn', bad: 'bad', unknown: 'neutral' };

/** Lifecycles already surfaced by the attention list or the main sections. */
const COVERED = new Set(['running', 'queued', 'retrying', 'closed']);

export function splitRepoTasks(tasks, attention) {
  const flagged = new Set(attention.map((a) => a.task_key));
  const running = tasks.filter((t) => t.lifecycle === 'running' && t.kind !== 'epic');
  const retrying = tasks.filter((t) => t.lifecycle === 'retrying' && t.kind !== 'loop' && t.kind !== 'epic');
  const queued = tasks.filter((t) => t.lifecycle === 'queued' && t.kind !== 'loop' && t.kind !== 'epic');
  retrying.sort((a, b) => (a.retry_not_before ?? '').localeCompare(b.retry_not_before ?? '') || a.updated_at.localeCompare(b.updated_at));
  queued.sort((a, b) => a.updated_at.localeCompare(b.updated_at));
  const done = tasks.filter((t) => t.lifecycle === 'closed' && t.kind !== 'loop').sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  const other = tasks.filter((t) => !COVERED.has(t.lifecycle) && t.kind !== 'loop' && t.kind !== 'epic' && !flagged.has(t.task_key));
  return { running, upcoming: [...retrying, ...queued], done, other };
}

export function createRepoPage(ctx) {
  const repoId = ctx.params.repoId;
  ctx.setTitle(repoId);
  const st = { data: null, error: null };

  async function refresh(change) {
    if (change && change.repo_id && change.repo_id !== repoId) return;
    try {
      st.data = await ctx.api.get(`/api/repos/${encodeURIComponent(repoId)}`);
      st.error = null;
    } catch (error) {
      if (isAbort(error)) return;
      st.error = error;
    }
    render();
  }

  function render() {
    const d = st.data;
    const ov = ctx.overview;
    const q = ctx.query.q ?? '';
    const matches = (t) => matchesQuery([t.issue_number, t.issue_identifier, t.title, t.labels, t.feature_labels, t.agent_provider, t.agent_mode, t.loop_id, lifecycleMeta(t.lifecycle).label], q);
    const attention = ov ? ov.attention.filter((a) => a.repo_id === repoId && matchesQuery([a.issue_number, a.title, a.detail, a.reason, a.pr_number], q)) : null;
    const groups = { you: [], stuck: [], limits: [] };
    for (const item of attention ?? []) groups[attentionGroup(item.reason)].push(item);
    const stalled = new Set((attention ?? []).filter((a) => a.reason === 'stale_run').map((a) => a.task_key));
    const live = new Map((ov?.running ?? []).map((r) => [r.task_key, r]));
    const parts = d ? splitRepoTasks(d.tasks.filter(matches), attention ?? []) : null;
    const body = (fn, lines) => asyncBody(st, fn, { onRetry: () => refresh(null), lines });

    ctx.draw(
      header(d, st, ov, q),
      section(
        { key: 'you', title: 'Waiting on you', count: attention ? groups.you.length : null, tone: groups.you.length ? 'you' : null },
        attention ? attentionRows(groups.you, { key: `repo-you-${repoId}`, showRepo: false, empty: 'Nothing is waiting on you' }) : ctx.overviewError ? errorBlock(ctx.overviewError) : asyncBody({ data: null }, () => null),
      ),
      groups.stuck.length || groups.limits.length
        ? section(
            { key: 'stuck', title: 'Stuck or failed', count: groups.stuck.length, tone: groups.stuck.length ? 'stuck' : null },
            groups.stuck.length ? attentionRows(groups.stuck, { key: `repo-stuck-${repoId}`, showRepo: false }) : null,
            noticeList(groups.limits, { showRepo: false }),
          )
        : null,
      section(
        { key: 'running', title: 'In progress', count: parts ? parts.running.length : null },
        body(() => (parts.running.length
          ? rowList(parts.running.map((t) => runningRow(live.get(t.task_key) ?? { ...t, status: t.status, started_at: null, elapsed_ms: null, last_activity: null }, { showRepo: false, stalled: stalled.has(t.task_key) || t.stale })), { label: 'Running tasks' })
          : emptyBlock('No agents running here'))),
      ),
      section(
        { key: 'upcoming', title: 'Up next', count: parts ? parts.upcoming.length : null },
        body(() => (parts.upcoming.length ? limited(`repo-up-${repoId}`, parts.upcoming, LIST_LIMIT, (rows) => rowList(rows.map((t) => upcomingRow(t, { showRepo: false })), { label: 'Upcoming tasks' }), { noun: 'task' }) : emptyBlock('Nothing queued'))),
      ),
      section(
        { key: 'done', title: 'Done', count: parts ? parts.done.length : null, description: 'most recent' },
        body(() => (parts.done.length ? limited(`repo-done-${repoId}`, parts.done, LIST_LIMIT, (rows) => rowList(rows.map((t) => doneRow(t, { showRepo: false })), { label: 'Finished tasks' }), { noun: 'task' }) : emptyBlock('Nothing finished yet'))),
      ),
      parts && parts.other.length
        ? section({ key: 'other', title: 'Other open tasks', count: parts.other.length }, rowList(parts.other.map((t) => taskRow(t)), { label: 'Other open tasks' }))
        : null,
      h(
        'div.cols-2',
        section({ key: 'loops', title: 'Loops', count: d ? d.loops.length : null }, body(() => loopRows(d.loops.filter((l) => matchesQuery([l.loop_id, l.status, l.last_outcome], q)), d.recent_events.length > 0))),
        section({ key: 'prs', title: 'Pull requests', count: d ? d.pull_requests.length : null }, body(() => prRows(d.pull_requests.filter((p) => matchesQuery([p.number, p.title, p.head_ref, p.issue_number], q))))),
      ),
      d && d.epics.length ? section({ key: 'epics', title: 'Epics', count: d.epics.length }, epicList(d.epics)) : null,
    );
  }

  function header(d, state, ov, q) {
    const summary = d ?? ov?.repos.find((r) => r.repo_id === repoId) ?? null;
    const pollMs = ov?.orchestrator.polling_interval_ms;
    return h(
      'header.page-head',
      { key: 'repo-head' },
      h(
        'div.page-head-main',
        h('p.crumbs', h('a', { href: '#/' }, 'Inbox'), ' / ', 'Repository'),
        h(
          'div.page-top',
          h('h1.page-title', summary ? dot(summary.enabled ? LEVEL_TONE[summary.level] ?? 'neutral' : 'neutral', summary.enabled ? `Health: ${summary.level}` : 'Disabled') : null, repoId, summary && !summary.enabled ? chip('disabled') : null),
          toolbar({
            label: 'Filter tasks',
            search: searchControl({ id: 'repo-search', value: q, placeholder: 'Search  /', label: 'Search tasks', onInput: (v) => ctx.setQuery({ q: v }) }),
            extra: [
              h('a.small', { href: `#/?repo=${encodeURIComponent(repoId)}` }, 'Inbox for this repository'),
              h('a.small', { href: `#/events?repo=${encodeURIComponent(repoId)}` }, 'Events'),
            ],
          }),
        ),
        summary
          ? h(
              'div.page-meta',
              summary.owner && summary.repo ? extLink(`https://github.com/${summary.owner}/${summary.repo}`, `${summary.owner}/${summary.repo}`) : null,
              h('span', h('strong.num', String(summary.capacity.running)), ` of ${summary.capacity.max_concurrent_agents} agents running`),
              h('span', { class: isPollStale(summary, pollMs) ? 'stale' : null }, 'polled ', timeEl(summary.last_poll_at)),
            )
          : state.error ? errorBlock(state.error, () => refresh(null)) : null,
      ),
      summary && summary.flags.length
        ? h(
            'ul.flag-detail',
            summary.flags.map((f) =>
              h(
                'li',
                { key: `${f.kind}-${f.message}` },
                levelTag(f.level, flagLabel(f.kind)),
                h('span', f.message),
                f.count != null && f.count > 1 ? h('span.small.muted', plural(f.count, 'occurrence')) : null,
                f.since ? h('span.small.muted', 'since ', timeEl(f.since)) : null,
              ),
            ),
          )
        : null,
    );
  }

  return { refresh, render, onOverview: render };
}

function loopMarker(l) {
  if (!l.pause_reason) return null;
  if (/question|needs.?info|input/i.test(l.pause_reason)) return tag('?', 'Question', 'warn', { title: l.pause_reason });
  return tag('‖', 'Paused', 'warn', { title: l.pause_reason });
}

function loopRows(loops, hasHistory) {
  if (!loops.length) return emptyBlock('No loops configured');
  return rowList(
    loops.map((l) =>
      row({
        key: l.task_key,
        className: 'loop-row',
        lead: loopStatusTag(l, { hasHistory }),
        title: l.loop_id,
        titleHref: taskHref(l.task_key),
        side: [
          loopMarker(l),
          l.enabled ? h('span.row-when', { title: l.next_due_at ? `Next run due ${l.next_due_at}` : null }, 'next ', timeEl(l.next_due_at)) : h('span.row-when.muted', 'disabled'),
          l.interval_ms != null ? h('span.row-when.muted', `every ${duration(l.interval_ms)}`) : null,
        ],
        sub: l.pause_reason
          ? reasonView(l.pause_reason)
          : l.last_error
            ? h('span.tone-text-bad', { title: l.last_error }, truncate(l.last_error, 160))
            : l.last_outcome
              ? [h('span', `last run ${codeLabel(l.last_outcome).toLowerCase()}`), ' ', timeEl(l.last_finished_at ?? l.last_started_at)]
              : null,
      }),
    ),
    { label: 'Loops' },
  );
}

function prState(pr) {
  if (pr.merge_blocked_reasons.length) return tag('⊘', 'Merge blocked', 'warn');
  const label = pr.review_labels.map((l) => l.replace(/^symphony-review:/, '')).join(', ');
  if (label) return tag('◇', codeLabel(label), 'review');
  if (pr.review_claim_status) return tag('◇', codeLabel(pr.review_claim_status), 'review');
  return tag('○', 'Open', 'neutral');
}

function prRows(prs) {
  if (!prs.length) return emptyBlock('No open pull requests tracked');
  return rowList(
    prs.map((pr) =>
      row({
        key: String(pr.number),
        className: 'pr-row',
        lead: prState(pr),
        ref: `#${pr.number}`,
        title: pr.title ?? pr.head_ref ?? '—',
        titleHref: pr.url ?? null,
        side: [
          pr.issue_number != null ? taskLink(pr.task_key, `issue #${pr.issue_number}`, { className: 'row-pr' }) : null,
          pr.feedback_round != null ? h('span.row-when.muted', { title: 'Review feedback rounds used' }, `round ${pr.feedback_round}/${pr.max_feedback_rounds ?? '?'}`) : null,
          h('span.row-when.muted', timeEl(pr.updated_at ?? pr.last_merge_assessment_at)),
        ],
        sub: pr.merge_blocked_reasons.length
          ? pr.merge_blocked_reasons.map((reason, i) => [i ? h('span.sep', '·') : null, reasonView(reason)])
          : null,
      }),
    ),
    { label: 'Pull requests' },
  );
}

function epicList(epics) {
  return h(
    'ul.epic-list',
    epics.map((e) =>
      h(
        'li.epic-item',
        { key: e.task_key },
        disclosure(
          `repo-epic:${e.task_key}`,
          {
            summary: h(
              'span.epic-row',
              h('span.epic-title', h('span.ref', taskRef(e)), ' ', e.title),
              h('span', e.status === 'completed' ? tag('✓', 'Completed', 'good') : null, ' ', meter(e.terminal_children, e.total_children, { label: `${e.terminal_children} of ${e.total_children} children done` })),
            ),
          },
          () => [
            h('p.small.muted', taskLink(e.task_key, 'Open epic'), ' · ', `${e.open_children} open · updated `, timeEl(e.updated_at)),
            epicChildren(e),
          ],
        ),
      ),
    ),
  );
}

export function epicChildren(epic) {
  if (!epic.children.length) return emptyBlock('No children recorded');
  return h(
    'ul.child-list',
    epic.children.map((c) =>
      h(
        'li.child',
        { key: c.issue_identifier },
        c.lifecycle ? lifecycleTag(c.lifecycle, { className: 'small' }) : chip(codeLabel(c.state)),
        c.issue_number != null ? taskLink(`${epic.repo_id}/${c.issue_number}`, `#${c.issue_number}`, { className: 'ref' }) : h('span.ref', c.issue_identifier),
        h('span.child-title', c.title),
        c.queued ? chip('queued') : null,
        c.skipped_reason ? h('span.small.muted', { title: c.skipped_reason }, `skipped: ${truncate(c.skipped_reason, 60)}`) : null,
        extLink(c.issue_url, 'GitHub', { className: 'small' }),
      ),
    ),
  );
}

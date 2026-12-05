// Home: a brief, what changed since the last visit, what needs you, today,
// repositories, scheduled loops and limits. Healthy things stay quiet; only
// problems get warn/bad styling, always with words.

import { h, timeEl } from '../lib/dom.js';
import { levelGlyph, emptyBlock } from '../lib/components.js';
import { plural, codeLabel, isPollStale, flagLabel, duration } from '../lib/format.js';
import { repoHref, taskHref, buildHash } from '../lib/router.js';
import { briefSentence, sinceLastLooked, repoStateLine, loopState, QUIET_FLAGS } from '../lib/inbox.js';
import { entryRow } from './sidebar.js';

/**
 * renderHome({ ov, inbox, repo, lastVisit, waiting, hrefFor, selection })
 * `inbox` is buildInbox()'s result for the current filter; `waiting` the per-repo counts.
 */
export function renderHome({ ov, inbox, repo, lastVisit, waiting, hrefFor, loopResult = () => null, onRunLoop = null }) {
  const repos = (ov.repos ?? []).filter((r) => !repo || r.repo_id === repo);
  const loops = (ov.loops ?? []).filter((l) => !repo || l.repo_id === repo);
  const loopsOff = (ov.loops_disabled ?? []).filter((l) => !repo || l.repo_id === repo);
  const loopOpts = { showRepo: !repo, loopResult, onRunLoop };
  const since = sinceLastLooked({
    lastVisit,
    recentDone: (ov.recent_done ?? []).filter((t) => !repo || t.repo_id === repo),
    attention: (ov.attention ?? []).filter((a) => !repo || a.repo_id == null || a.repo_id === repo),
  });
  return h(
    'div.home',
    { key: 'home' },
    h(
      'section.home-brief',
      h('h1.home-title', { id: 'detail-title', tabindex: '-1' }, 'Home'),
      h('p.lede', briefSentence({ you: inbox.you.length, stuck: inbox.stuck.length, running: inbox.running.length, repos: repos.length, repo })),
      since ? h('p.lede', since) : null,
    ),
    inbox.you.length
      ? homeSection('Needs you', h('ul.card.entry-list', { 'aria-label': 'Needs you' }, inbox.you.map((e) => h('li', { key: e.id }, entryRow(e, { href: hrefFor(e.id), compact: true })))))
      : null,
    ov.today ? homeSection(repo ? 'Today, all repositories' : 'Today', today(ov.today)) : null,
    homeSection('Repositories', repoTable(repos, ov, waiting)),
    loops.length || loopsOff.length
      ? homeSection(
          'Scheduled',
          loops.length ? loopTable(loops, loopOpts) : null,
          loopsOff.length
            ? h(
                'details.loops-off',
                { key: 'loops-off' },
                h('summary', `Switched off (${loopsOff.length})`),
                h('p.small.muted.loops-off-note', 'These never run on their own. Run now starts one once and leaves it switched off.'),
                loopTable(loopsOff, { ...loopOpts, off: true }),
              )
            : null,
        )
      : null,
    homeSection('Limits', limits(ov, repos)),
    h('p.home-more.small.muted', 'More: ', h('a', { href: '#/history' }, 'History'), ' · ', h('a', { href: '#/events' }, 'Events')),
    h(
      'p.shortcuts.home-keys',
      h('span', h('kbd', 'j'), ' ', h('kbd', 'k'), ' next / previous item'),
      h('span', h('kbd', /Mac|iPhone|iPad/.test(navigator.platform || '') ? '⌘' : 'Ctrl'), ' ', h('kbd', '↵'), ' send a reply'),
      h('span', h('kbd', 'g'), ' ', h('kbd', 'h'), ' history'),
      h('span', h('kbd', 'g'), ' ', h('kbd', 'e'), ' events'),
    ),
  );
}

function homeSection(title, ...body) {
  const id = `home-${title.toLowerCase().replace(/[^a-z]+/g, '-')}`;
  return h('section.home-section', { key: id, 'aria-labelledby': id }, h('h2.hh', { id }, title), body);
}

function today(t) {
  const item = (label, value) => h('div', h('dt', label), h('dd', value));
  return h(
    'dl.card.today',
    item('Merged', plural(t.merged, 'pull request')),
    item('Completed', plural(t.completed, 'task')),
    item('Failed', plural(t.failed, 'task')),
    item('Paused for you', plural(t.paused, 'task')),
  );
}

const LEVEL_CLASS = { warn: 'tone-text-warn', bad: 'tone-text-bad' };

function stateCell(text, level, { glyph = true } = {}) {
  const cls = LEVEL_CLASS[level];
  return h('span.state', { class: cls ? [cls, 'strong'] : null }, cls && glyph ? [levelGlyph(level, { label: null }), ' '] : null, text);
}

function repoTable(repos, ov, waiting) {
  if (!repos.length) return emptyBlock('No repositories');
  const pollMs = ov.orchestrator?.polling_interval_ms;
  return h(
    'div.card.table-card',
    h(
      'table.ht.stackable',
      h('caption.sr-only', 'Repositories'),
      h('thead', h('tr', h('th', { scope: 'col' }, 'Repository'), h('th', { scope: 'col' }, 'Agents'), h('th', { scope: 'col' }, 'Queued'), h('th', { scope: 'col' }, 'Needs you'), h('th', { scope: 'col' }, 'State'))),
      h(
        'tbody',
        repos.map((r) => {
          const state = repoStateLine(r);
          const stale = r.enabled && isPollStale(r, pollMs) && state.level === 'ok';
          const needs = waiting.get(r.repo_id) ?? 0;
          const queued = r.counts.queued + r.counts.retrying;
          return h(
            'tr',
            { key: r.repo_id },
            h('th', { scope: 'row', 'data-label': 'Repository' }, h('a.strong', { href: repoHref(r.repo_id), title: `Open ${r.repo_id}` }, r.repo_id)),
            h('td', { 'data-label': 'Agents' }, r.enabled ? `${r.capacity.running} of ${r.capacity.max_concurrent_agents}` : '—'),
            h('td', { 'data-label': 'Queued' }, String(queued)),
            h('td', { 'data-label': 'Needs you' }, needs ? h('a', { href: buildHash('/', { repo: r.repo_id }), title: `Show only ${r.repo_id} in the inbox` }, String(needs)) : '0'),
            h('td.state-cell', { 'data-label': 'State', title: (r.flags ?? []).map((f) => `${flagLabel(f.kind)}: ${f.message}`).join('\n') || null }, stale ? stateCell('Last poll is late', 'warn') : stateCell(state.text, state.level)),
          );
        }),
      ),
    ),
  );
}

function loopTable(loops, { showRepo, loopResult, onRunLoop, off = false }) {
  return h(
    'div.card.table-card',
    h(
      'table.ht.stackable',
      h('caption.sr-only', 'Scheduled loops'),
      h('thead', h('tr', h('th', { scope: 'col' }, 'Loop'), showRepo ? h('th', { scope: 'col' }, 'Repository') : null, h('th', { scope: 'col' }, 'Next run'), h('th', { scope: 'col' }, 'Last run'), onRunLoop ? h('th', { scope: 'col' }, h('span.sr-only', 'Run')) : null)),
      h(
        'tbody',
        loops.map((l) => {
          const s = loopState(l);
          let next;
          if (s.next === 'running') next = 'Running now';
          else if (s.next === 'paused') next = stateCell('Paused: needs your answer', 'warn');
          else if (s.next === 'stopped') next = stateCell('Stopped after a failure', 'bad');
          else if (s.next === 'due') next = h('span', { title: 'Waits for a free agent slot' }, 'Due now');
          else if (s.next === 'scheduled') next = [s.retrying ? 'Retry ' : null, timeEl(l.next_due_at)];
          else next = h('span.muted', 'No schedule');
          if (off && s.next !== 'running' && s.next !== 'paused' && s.next !== 'stopped') next = h('span.muted', 'Switched off');
          const r = loopResult(l.task_key);
          const queued = l.run_requested || (r?.status === 'done' && Date.now() - r.at < 90_000);
          const canRun = !queued && s.next !== 'running' && s.next !== 'paused' && s.next !== 'stopped' && r?.status !== 'sending';
          const lastAt = l.last_finished_at ?? l.last_started_at;
          const last = l.last_outcome
            ? [codeLabel(l.last_outcome), ' ', timeEl(lastAt)]
            : lastAt ? ['Ran ', timeEl(lastAt)] : h('span.muted', 'Never run');
          return h(
            'tr',
            { key: l.task_key },
            h('th', { scope: 'row', 'data-label': 'Loop' }, h('a.strong', { href: taskHref(l.task_key) }, l.loop_id), l.interval_ms != null ? h('span.muted.small', ` every ${duration(l.interval_ms)}`) : null, l.description ? h('span.loop-desc', l.description) : null),
            showRepo ? h('td', { 'data-label': 'Repository' }, l.repo_id) : null,
            h('td', { 'data-label': 'Next run' }, next),
            h('td', { 'data-label': 'Last run', title: l.last_error ?? null }, last),
            onRunLoop
              ? h(
                  'td.loop-run',
                  queued
                    ? h('span.loop-queued', { role: 'status' }, '✓ Queued to run now')
                    : h('button.btn.compact', { type: 'button', disabled: !canRun || null, 'aria-label': `Run ${l.loop_id} now`, on: { click: () => onRunLoop(l) } }, r?.status === 'sending' ? 'Starting…' : 'Run now'),
                  r?.status === 'error' ? h('span.loop-error', { role: 'alert' }, r.error?.message ?? 'Could not start it.') : null,
                )
              : null,
          );
        }),
      ),
    ),
  );
}

function limits(ov, repos) {
  const rows = [];
  const o = ov.orchestrator;
  if (o) {
    if (o.shutting_down) rows.push(['Orchestrator', stateCell('Shutting down', 'warn')]);
    else if (!o.alive) rows.push(['Orchestrator', stateCell(o.message || 'Not running', 'bad')]);
    else if (o.level !== 'ok') rows.push(['Orchestrator', stateCell(o.message || 'Running with problems', o.level === 'bad' ? 'bad' : 'warn')]);
    else rows.push(['Orchestrator', ['Running', o.last_heartbeat_at ? [', heartbeat ', timeEl(o.last_heartbeat_at)] : null]]);
  }
  const flags = (kind) => repos.flatMap((r) => (r.enabled ? (r.flags ?? []).filter((f) => f.kind === kind).map((f) => ({ ...f, repo: r.repo_id })) : []));
  const flagRows = (label, kind, quiet) => {
    const list = flags(kind);
    if (!list.length) return rows.push([label, quiet]);
    for (const f of list) rows.push([label, stateCell(`${f.repo}: ${f.message}`, f.level === 'bad' ? 'bad' : 'warn'), f.since]);
  };
  flagRows('Agent providers', 'provider_backoff', 'Within limits');
  flagRows('GitHub', 'github_backoff', 'Within limits');
  flagRows('Disk', 'storage_blocked', 'Enough free space');
  const polling = [...flags('tick_error'), ...flags('stale_poll'), ...flags('no_heartbeat')];
  if (polling.length) for (const f of polling) rows.push(['Polling', stateCell(`${f.repo}: ${f.message}`, f.level === 'bad' ? 'bad' : 'warn'), f.since]);
  else rows.push(['Polling', 'Every repository polled on time']);
  const busy = repos.flatMap((r) => (r.flags ?? []).filter((f) => QUIET_FLAGS.has(f.kind)).map((f) => `${r.repo_id}: ${f.message}`));
  if (busy.length) rows.push(['Capacity', busy.length === 1 ? busy[0] : `${plural(busy.length, 'repository', 'repositories')} waiting for a free slot`]);
  return h(
    'div.card.table-card',
    h(
      'table.ht.stackable.limits',
      h('caption.sr-only', 'Limits'),
      h('tbody', rows.map(([label, value, since], i) => h('tr', { key: `${label}-${i}` }, h('th', { scope: 'row' }, label), h('td', value, since ? h('span.muted.small', ' since ', timeEl(since)) : null)))),
    ),
  );
}

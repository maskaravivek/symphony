// Inbox sidebar: repository filter, Home, and the groups Needs you, Stuck,
// Running, Up next and Done this week. Rows are links, so every selection
// has an address.

import { h, timeEl, waitEl } from '../lib/dom.js';
import { tag, limited } from '../lib/components.js';

const LIST_LIMIT = 8;

export const GROUPS = [
  { key: 'you', label: 'Needs you', empty: 'Nothing needs you' },
  { key: 'stuck', label: 'Stuck', empty: 'Nothing is stuck' },
  { key: 'running', label: 'Running', empty: 'No agents running' },
  { key: 'next', label: 'Up next', empty: 'Nothing queued', limit: LIST_LIMIT, noun: 'queued task' },
  { key: 'done', label: 'Done this week', empty: 'Nothing finished this week', limit: LIST_LIMIT, noun: 'finished task' },
];

function sinceEl(entry) {
  switch (entry.group) {
    case 'you': return waitEl(entry.since, 'waiting ');
    case 'stuck': return entry.since ? timeEl(entry.since) : null;
    case 'running': return entry.stalled ? h('span', 'may be stalled') : waitEl(entry.since, 'active ', { className: null });
    case 'next': return entry.task?.lifecycle === 'retrying' && entry.since ? timeEl(entry.since, { prefix: 'retry ' }) : null;
    case 'done': return entry.since ? timeEl(entry.since) : null;
    default: return null;
  }
}

/** One sidebar (or Home "Needs you") row. `compact` drops the title line. */
/** The small line under a row: the ref, then what a running agent last did, or the title when the headline is something else. */
function metaLine(entry) {
  if (entry.activity) return [`${entry.ref} · `, h('span', { class: entry.activityMono ? 'mono' : null }, entry.activity)];
  return entry.title && entry.title !== entry.glance ? `${entry.ref} · ${entry.title}` : entry.ref;
}

export function entryRow(entry, { href, selected = false, compact = false } = {}) {
  return h(
    'a.side-row',
    {
      key: `row:${entry.id}`,
      href,
      class: [selected ? 'sel' : null, `group-${entry.group}`],
      'aria-current': selected ? 'true' : null,
      dataset: { entry: entry.id },
    },
    h(
      'span.rtop',
      tag(null, entry.tag.label, entry.tag.tone, { className: 'kind-tag' }),
      compact ? h('span.rref', entry.ref) : null,
      h('span.rwhen', sinceEl(entry)),
    ),
    h('span.rq', entry.glance),
    compact ? null : h('span.rmeta', metaLine(entry)),
  );
}

/**
 * renderSidebar({ inbox, selection, repo, repoOptions, onRepo, homeStatus, hrefFor, homeHref, homeSelected })
 */
export function renderSidebar({ inbox, selection, repo, repoOptions, onRepo, homeStatus, homeTone, hrefFor, homeHref, homeSelected, loading }) {
  return h(
    'nav.sidebar',
    { 'aria-label': 'Inbox', id: 'sidebar' },
    h(
      'div.sidebar-filter',
      h('label.sr-only', { for: 'repo-filter' }, 'Repository filter'),
      h(
        'select.control.repo-filter',
        { id: 'repo-filter', value: repo, on: { change: (e) => onRepo(e.currentTarget.value) } },
        repoOptions.map((o) => h('option', { value: o.value, selected: o.value === repo }, o.label)),
      ),
    ),
    h(
      'a.side-row.home-row',
      { key: 'row:home', href: homeHref, class: homeSelected ? 'sel' : null, 'aria-current': homeSelected ? 'true' : null, dataset: { entry: 'home' } },
      h('span.rq.home-label', homeIcon(), 'Home'),
      h('span.rmeta', { class: homeTone ? `tone-text-${homeTone}` : null }, homeStatus),
    ),
    loading
      ? h('p.side-empty', 'Loading…')
      : GROUPS.map((g) => {
          const items = inbox[g.key];
          const headingId = `side-${g.key}`;
          const list = (rows) => h('ul.side-list', { 'aria-labelledby': headingId }, rows.map((e) => h('li', { key: e.id }, entryRow(e, { href: hrefFor(e.id), selected: e.id === selection }))));
          return h(
            'section.side-group',
            { key: `group:${g.key}`, class: `side-${g.key}` },
            h('h2.side-head', { id: headingId }, h('span', g.label), h('span.count', { 'aria-label': `${items.length} items` }, String(items.length))),
            items.length
              ? g.limit
                ? h('div.side-limited', limited(`side-${g.key}`, items, g.limit, list, { noun: g.noun }))
                : list(items)
              : h('p.side-empty', { class: g.key === 'you' || g.key === 'stuck' ? 'calm' : null }, g.empty),
          );
        }),
  );
}

/** Entries visible in the sidebar, in order (respects "Show all" toggles). */
export function visibleOrder(inbox, isExpanded) {
  const order = ['home'];
  for (const g of GROUPS) {
    const items = inbox[g.key];
    const shown = g.limit && !isExpanded(`side-${g.key}`) ? items.slice(0, g.limit) : items;
    for (const e of shown) order.push(e.id);
  }
  return order;
}

function homeIcon() {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('width', '16');
  svg.setAttribute('height', '16');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('class', 'home-icon');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', 'M2.5 7.2L8 2.5l5.5 4.7V13.5h-3.6V9.6H6.1v3.9H2.5z');
  svg.appendChild(path);
  return svg;
}

// Symphony dashboard entry: shell header, hash router, live refresh and
// keyboard shortcuts. The inbox (./pages/inbox.js) renders Home, tasks and
// notices; Repo, History and Events are separate pages. Shared code in ./lib/.

import { readTheme, setTheme, otherTheme } from './lib/theme.js';
import { h, render, onRequestRender, startTicker, timeEl } from './lib/dom.js';
import { parseHash, matchRoute, buildHash, sameRoute, isInboxRoute } from './lib/router.js';
import { createScope, getJson, isAbort, isMockMode, errorMessage } from './lib/api.js';
import { startLive } from './lib/live.js';
import { dot } from './lib/components.js';
import { absTime, duration } from './lib/format.js';
import { createInboxPage } from './pages/inbox.js';
import { createRepoPage } from './pages/repo.js';
import { createHistoryPage } from './pages/history.js';
import { createEventsPage } from './pages/events.js';
import { createNotFoundPage } from './pages/notFound.js';

const PAGES = {
  inbox: createInboxPage,
  repo: createRepoPage,
  history: createHistoryPage,
  events: createEventsPage,
  'not-found': createNotFoundPage,
};


const headerEl = document.getElementById('app-header');
const mainEl = document.getElementById('main');
const footerEl = document.getElementById('app-footer');

const shell = {
  overview: null,
  overviewError: null,
  overviewPromise: null,
  overviewController: null,
  githubRefreshing: false,
  liveState: 'connecting',
  theme: setTheme(readTheme(globalThis.localStorage)),
};

let current = null; // { route, pageName, query, page, scope }

const pageNameFor = (route) => (isInboxRoute(route) ? 'inbox' : route.name);

// ---------------------------------------------------------------------------
// Overview store (shared by the header and every page)
// ---------------------------------------------------------------------------

function loadOverview({ github = false } = {}) {
  if (shell.overviewPromise && !github) return shell.overviewPromise;
  shell.overviewController?.abort();
  const controller = new AbortController();
  shell.overviewController = controller;
  const promise = getJson('/api/overview', github ? { github: 1 } : null, { signal: controller.signal })
    .then((data) => {
      shell.overview = data;
      shell.overviewError = null;
      return data;
    })
    .catch((error) => {
      if (!isAbort(error)) shell.overviewError = error;
      throw error;
    })
    .finally(() => {
      if (shell.overviewPromise === promise) shell.overviewPromise = null;
      renderHeader();
      current?.page.onOverview?.();
    });
  shell.overviewPromise = promise;
  return promise;
}

async function refreshGithub() {
  if (shell.githubRefreshing) return;
  shell.githubRefreshing = true;
  renderHeader();
  try {
    await loadOverview({ github: true });
  } catch {
    // shown in the header
  } finally {
    shell.githubRefreshing = false;
    renderHeader();
  }
  current?.page.refresh({ at: new Date().toISOString(), scope: 'github', repo_id: null });
}

// ---------------------------------------------------------------------------
// Header
// ---------------------------------------------------------------------------

function orchestratorItem() {
  const o = shell.overview?.orchestrator;
  if (!o) {
    if (shell.overviewError) return h('span.status-item', { title: errorMessage(shell.overviewError) }, dot('neutral', null), 'Status unknown');
    return h('span.status-item.muted', dot('neutral', null), 'Checking…');
  }
  const details = [
    o.message,
    o.pid != null ? `pid ${o.pid}` : null,
    o.started_at ? `started ${absTime(o.started_at)}` : null,
    o.last_heartbeat_at ? `last heartbeat ${absTime(o.last_heartbeat_at)}` : null,
    o.polling_interval_ms ? `polls every ${duration(o.polling_interval_ms)}` : null,
  ].filter(Boolean).join('\n');
  let tone;
  let label;
  if (o.shutting_down) { tone = 'warn'; label = 'shutting down'; }
  else if (o.alive) { tone = o.level === 'ok' ? 'good' : o.level === 'warn' ? 'warn' : 'bad'; label = 'running'; }
  else { tone = 'bad'; label = o.last_heartbeat_at ? 'down' : 'no heartbeat'; }
  return h(
    'span.status-item',
    { title: details || null },
    dot(tone, null),
    h('span', 'Orchestrator ', h('strong', label)),
    o.last_heartbeat_at && !o.alive ? h('span.muted', ' · ', timeEl(o.last_heartbeat_at)) : null,
  );
}

function agentsItem() {
  const ov = shell.overview;
  if (!ov) return null;
  const running = ov.orchestrator.running_agents ?? ov.totals.running;
  const max = ov.orchestrator.max_concurrent_agents ?? ov.repos.reduce((n, r) => n + (r.capacity.max_concurrent_agents ?? 0), 0);
  return h('span.status-item', { title: `${running} agents running of ${max} allowed` }, h('span.num', String(running)), ` of ${max} agents`);
}

const LIVE_META = {
  connecting: { label: 'Connecting', title: 'Connecting to the live stream' },
  live: { label: 'Live', title: 'Receiving live updates from /api/stream' },
  polling: { label: 'Polling', title: 'Live stream unavailable; refreshing every 15s' },
  disconnected: { label: 'Disconnected', title: 'Cannot reach the dashboard server; will keep retrying' },
  mock: { label: 'Mock data', title: 'Showing fixtures from /ui/mock (mock=1)' },
};

function liveIndicator() {
  const meta = LIVE_META[shell.liveState] ?? LIVE_META.connecting;
  return h('span.live', { class: `live-${shell.liveState}`, title: meta.title, role: 'status' }, h('span.dot', { 'aria-hidden': 'true' }), meta.label);
}

function navLink(href, label, active) {
  return h('a.nav-link', { href, 'aria-current': active ? 'page' : null }, label);
}

function renderHeader() {
  const name = current?.pageName;
  render(
    headerEl,
    h(
      'div.header-inner',
      h('a.brand', { href: '#/' }, h('span.brand-mark', { 'aria-hidden': 'true' }, 'S'), h('span.brand-name', 'Symphony')),
      h(
        'nav.nav',
        { 'aria-label': 'Primary' },
        navLink('#/', 'Inbox', name === 'inbox'),
        navLink('#/history', 'History', name === 'history' || name === 'events'),
      ),
      h(
        'div.header-status',
        orchestratorItem(),
        agentsItem(),
        liveIndicator(),
        h(
          'button.quiet-button.refresh-button',
          {
            type: 'button',
            disabled: shell.githubRefreshing || null,
            title: 'Refresh dashboard state and GitHub issue and pull request details',
            on: { click: refreshGithub },
          },
          shell.githubRefreshing ? 'Refreshing…' : 'Refresh',
        ),
        h(
          'button.quiet-button.theme-button',
          {
            type: 'button',
            title: `Switch to ${otherTheme(shell.theme)} mode`,
            on: { click: () => { shell.theme = setTheme(otherTheme(shell.theme)); renderHeader(); } },
          },
          otherTheme(shell.theme) === 'dark' ? 'Dark mode' : 'Light mode',
        ),
      ),
    ),
  );
}

function renderFooter() {
  render(
    footerEl,
    h(
      'p.shortcuts',
      h('span', h('kbd', 'j'), ' ', h('kbd', 'k'), ' next / previous item'),
      h('span', h('kbd', isMac() ? '⌘' : 'Ctrl'), ' ', h('kbd', '↵'), ' send reply'),
      h('span', h('kbd', '/'), ' search (Repo, Events)'),
      h('span', h('kbd', 'g'), ' ', h('kbd', 'i'), ' inbox'),
      h('span', h('kbd', 'g'), ' ', h('kbd', 'h'), ' history'),
      h('span', h('kbd', 'g'), ' ', h('kbd', 'e'), ' events'),
      h('span', h('kbd', 'Esc'), ' clear'),
      isMockMode() ? h('span', 'Mock mode: data from /ui/mock') : null,
    ),
  );
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

function navigate(hash) {
  if (location.hash === hash) return;
  location.hash = hash;
}

function setQuery(patch) {
  if (!current) return;
  const query = { ...current.query, ...patch };
  for (const k of Object.keys(query)) if (query[k] == null || query[k] === '') delete query[k];
  current.query = query;
  const { path } = parseHash(location.hash);
  history.replaceState(history.state, '', `${location.pathname}${location.search}${buildHash(path, query)}`);
  current.page.onQuery?.();
  current.page.render();
}

function makeContext(route, scope) {
  return {
    params: route.params,
    get route() { return current?.route ?? route; },
    get query() { return current?.query ?? {}; },
    setQuery,
    navigate,
    api: scope,
    loadOverview,
    get overview() { return shell.overview; },
    get overviewError() { return shell.overviewError; },
    draw(...children) { render(mainEl, ...children); },
    setTitle(title) { document.title = title ? `${title} · Symphony` : 'Symphony'; },
  };
}

function onRoute({ initial = false } = {}) {
  const { path, query } = parseHash(location.hash || '#/');
  const route = matchRoute(path);
  const pageName = pageNameFor(route);
  if (current && sameRoute(current.route, route)) {
    current.query = query;
    current.page.onQuery?.();
    current.page.render();
    return;
  }
  if (current && pageName === 'inbox' && current.pageName === 'inbox') {
    // Selection changes stay on the same page so drafts, scroll and the live log survive.
    current.route = route;
    current.query = query;
    current.page.onRoute(route);
    return;
  }
  current?.scope.abort();
  current?.page.destroy?.();
  const scope = createScope();
  current = { route, pageName, query, scope, page: null };
  document.body.dataset.page = pageName;
  const page = PAGES[pageName](makeContext(route, scope));
  current.page = page;
  render(mainEl);
  page.render();
  renderHeader();
  if (!initial) {
    window.scrollTo(0, 0);
    mainEl.focus({ preventScroll: true });
  }
  if (pageName !== 'inbox') loadOverview().catch(() => {});
  page.refresh(null);
}

function refreshAll(change) {
  loadOverview().catch(() => {});
  current?.page.refresh(change);
}

// ---------------------------------------------------------------------------
// Keyboard shortcuts
// ---------------------------------------------------------------------------

let gPending = false;
let gTimer = null;

function clearSearch(input) {
  if (!input || !input.value) return false;
  input.value = '';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  return true;
}

document.addEventListener('keydown', (event) => {
  if (event.metaKey || event.ctrlKey || event.altKey) return;
  const target = event.target instanceof Element ? event.target : null;
  const typing = target?.closest('input, textarea, select, [contenteditable="true"]');
  if (event.key === 'Escape') {
    if (typing && target.matches('[data-page-search]')) {
      if (!clearSearch(target)) target.blur();
      event.preventDefault();
    } else if (!typing) {
      clearSearch(document.querySelector('[data-page-search]'));
    }
    gPending = false;
    return;
  }
  if (typing) return;
  if ((event.key === 'j' || event.key === 'k') && !gPending && current?.page.step) {
    event.preventDefault();
    current.page.step(event.key === 'j' ? 1 : -1);
    return;
  }
  if (event.key === '/') {
    const search = document.querySelector('[data-page-search]');
    if (search) {
      event.preventDefault();
      search.focus();
      search.select();
    }
    return;
  }
  if (gPending) {
    gPending = false;
    clearTimeout(gTimer);
    const dest = { i: '#/', o: '#/', h: '#/history', e: '#/events' }[event.key];
    if (dest) {
      event.preventDefault();
      navigate(dest);
    }
    return;
  }
  if (event.key === 'g') {
    gPending = true;
    clearTimeout(gTimer);
    gTimer = setTimeout(() => { gPending = false; }, 1200);
  }
});

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

function isMac() {
  return /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent || '');
}

// Keep --header-h in step with the (wrapping) header so the sidebar can stick below it.
if (typeof ResizeObserver !== 'undefined') {
  new ResizeObserver(() => {
    document.documentElement.style.setProperty('--header-h', `${headerEl.offsetHeight}px`);
  }).observe(headerEl);
}

onRequestRender(() => {
  current?.page.render();
  renderHeader();
});
document.querySelector('.skip-link').addEventListener('click', (event) => {
  event.preventDefault();
  mainEl.focus();
});
window.addEventListener('hashchange', () => onRoute());
startTicker();
renderFooter();
startLive({
  onChange: refreshAll,
  onState(state) {
    shell.liveState = state;
    renderHeader();
  },
});
onRoute({ initial: true });

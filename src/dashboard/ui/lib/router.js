// Pure hash routing helpers. No DOM access; safe to import from node tests.

const ROUTES = [
  { name: 'overview', pattern: [] },
  { name: 'home', pattern: ['home'] },
  { name: 'notice', pattern: ['notice', ':id'] },
  { name: 'repo', pattern: ['repo', ':repoId'] },
  { name: 'task-loop', pattern: ['task', ':repoId', 'loop', ':loopId'] },
  { name: 'task', pattern: ['task', ':repoId', ':issue'] },
  { name: 'history', pattern: ['history'] },
  { name: 'events', pattern: ['events'] },
];

function safeDecode(segment) {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/** "#/repo/x?q=a" → { path: "/repo/x", query: { q: "a" } } */
export function parseHash(hash) {
  let raw = String(hash ?? '');
  if (raw.startsWith('#')) raw = raw.slice(1);
  const qIndex = raw.indexOf('?');
  const pathPart = qIndex >= 0 ? raw.slice(0, qIndex) : raw;
  const queryPart = qIndex >= 0 ? raw.slice(qIndex + 1) : '';
  const path = `/${pathPart.replace(/^\/+/, '').replace(/\/+$/, '')}`;
  const query = {};
  for (const [k, v] of new URLSearchParams(queryPart)) query[k] = v;
  return { path, query };
}

export function matchRoute(path) {
  const segments = String(path ?? '/').split('/').filter(Boolean).map(safeDecode);
  for (const route of ROUTES) {
    if (route.pattern.length !== segments.length) continue;
    const params = {};
    let ok = true;
    for (let i = 0; i < route.pattern.length; i++) {
      const p = route.pattern[i];
      if (p.startsWith(':')) params[p.slice(1)] = segments[i];
      else if (p !== segments[i]) { ok = false; break; }
    }
    if (!ok) continue;
    if (route.name === 'task' && !/^\d+$/.test(params.issue)) continue;
    if (route.name === 'task') params.issue = Number(params.issue);
    return { name: route.name, params };
  }
  return { name: 'not-found', params: { path } };
}

/** Build "#/path?k=v", dropping empty values. */
export function buildHash(path, query = {}) {
  const search = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) {
    if (v == null || v === '' || v === false) continue;
    search.set(k, String(v));
  }
  const qs = search.toString();
  const p = path.startsWith('/') ? path : `/${path}`;
  return `#${p}${qs ? `?${qs}` : ''}`;
}

const enc = encodeURIComponent;

export function repoHref(repoId) {
  return `#/repo/${enc(repoId)}`;
}

/** TaskKey is `${repo}/${issue}` or `${repo}/loop/${loopId}`. */
export function splitTaskKey(taskKey) {
  const key = String(taskKey ?? '');
  const loop = key.match(/^(.+?)\/loop\/(.+)$/);
  if (loop) return { repoId: loop[1], loopId: loop[2], issue: null };
  const idx = key.lastIndexOf('/');
  if (idx <= 0) return null;
  const issue = key.slice(idx + 1);
  if (!/^\d+$/.test(issue)) return null;
  return { repoId: key.slice(0, idx), loopId: null, issue: Number(issue) };
}

export function taskHref(taskKey) {
  const parts = splitTaskKey(taskKey);
  if (!parts) return null;
  if (parts.loopId != null) return `#/task/${enc(parts.repoId)}/loop/${enc(parts.loopId)}`;
  return `#/task/${enc(parts.repoId)}/${parts.issue}`;
}

export function taskApiPath(params) {
  if (params.loopId != null) return `/api/tasks/${enc(params.repoId)}/loop/${enc(params.loopId)}`;
  return `/api/tasks/${enc(params.repoId)}/${params.issue}`;
}

/** Routes rendered by the two-pane inbox (Home, a task, a notice, or nothing selected). */
const INBOX_ROUTES = new Set(['overview', 'home', 'notice', 'task', 'task-loop']);

export function isInboxRoute(route) {
  return Boolean(route && INBOX_ROUTES.has(route.name));
}

/**
 * Inbox selection for a route: `null` (nothing chosen: Home on desktop, the
 * list on phones), `'home'`, `'task:<task key>'` or `'notice:<attention id>'`.
 */
export function selectionFromRoute(route) {
  if (!route) return null;
  if (route.name === 'home') return 'home';
  if (route.name === 'notice') return `notice:${route.params.id}`;
  if (route.name === 'task') return `task:${route.params.repoId}/${route.params.issue}`;
  if (route.name === 'task-loop') return `task:${route.params.repoId}/loop/${route.params.loopId}`;
  return null;
}

/** Hash for an inbox selection, keeping the query (repo filter). */
export function selectionHash(selection, query = {}) {
  let path = '/';
  if (selection === 'home') path = '/home';
  else if (typeof selection === 'string' && selection.startsWith('task:')) path = (taskHref(selection.slice(5)) ?? '#/').slice(1);
  else if (typeof selection === 'string' && selection.startsWith('notice:')) path = `/notice/${enc(selection.slice(7))}`;
  return buildHash(path, query);
}

/** Same page (route + params) regardless of query. */
export function sameRoute(a, b) {
  if (!a || !b || a.name !== b.name) return false;
  const ka = Object.keys(a.params);
  if (ka.length !== Object.keys(b.params).length) return false;
  return ka.every((k) => a.params[k] === b.params[k]);
}

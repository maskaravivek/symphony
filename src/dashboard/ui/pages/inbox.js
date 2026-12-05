// The inbox: one screen, two panes. The sidebar lists Home and every item
// (Needs you, Stuck, Running, Up next, Done this week); the right pane shows
// the selection. Routes `#/`, `#/home`, `#/task/...` and `#/notice/...` all
// render this page; the selection and the `repo` filter live in the hash.

import { h, ui, announce } from '../lib/dom.js';
import { loadingBlock, errorBlock, extLink } from '../lib/components.js';
import { isMockMode, postAction } from '../lib/api.js';
import { selectionFromRoute, selectionHash } from '../lib/router.js';
import { buildInbox, waitingByRepo, healthLine, stepSelection, inboxKind, mockActionMessage, githubUrl } from '../lib/inbox.js';
import { renderSidebar, visibleOrder } from './sidebar.js';
import { renderHome } from './home.js';
import { attentionDetail, taskDetail, goneDetail, MAX_TEXT } from './detail.js';
import { createTaskEvidence } from './evidence.js';

const LAST_VISIT_KEY = 'symphony.lastVisit';
const BASELINE_KEY = 'symphony.visitBaseline';
const AWAY_MS = 10 * 60_000;
const RESULT_TTL_MS = 15 * 60_000;
const EVIDENCE_CACHE = 12;

function readBaseline() {
  try {
    let base = sessionStorage.getItem(BASELINE_KEY);
    if (base == null) {
      base = localStorage.getItem(LAST_VISIT_KEY) ?? '';
      // Mock mode: pretend the last visit was two hours ago so the sentence can be seen.
      if (!base && isMockMode()) base = new Date(Date.now() - 2 * 3600_000).toISOString();
      sessionStorage.setItem(BASELINE_KEY, base);
    }
    return base || null;
  } catch {
    return null;
  }
}

function markVisit(at = new Date()) {
  try {
    localStorage.setItem(LAST_VISIT_KEY, at.toISOString());
  } catch {
    // storage unavailable
  }
}

const isPhone = () => window.matchMedia('(max-width: 720px)').matches;

export function createInboxPage(ctx) {
  let selection = selectionFromRoute(ctx.route);
  const drafts = new Map(); // entry id → { picked, note }
  const results = new Map(); // entry id → { status, action, message, error, itemId, since, snapshot, at }
  const handled = new Set(); // attention ids handled locally (mock mode)
  const evidences = new Map(); // task key → evidence controller
  let activeEvidence = null;
  let pendingFocus = null;
  let intended = undefined; // selection requested by j/k before its hashchange arrives
  let baseline = readBaseline();
  let hiddenAt = null;

  markVisit();
  const onVisibility = () => {
    if (document.hidden) {
      hiddenAt = Date.now();
      markVisit();
    } else if (hiddenAt && Date.now() - hiddenAt > AWAY_MS) {
      baseline = new Date(hiddenAt).toISOString();
      try { sessionStorage.setItem(BASELINE_KEY, baseline); } catch { /* ignore */ }
      hiddenAt = null;
      render();
    }
  };
  const onHide = () => markVisit();
  document.addEventListener('visibilitychange', onVisibility);
  window.addEventListener('pagehide', onHide);

  const repo = () => ctx.query.repo ?? '';
  const filterQuery = () => (repo() ? { repo: repo() } : {});
  const hrefFor = (id) => selectionHash(id, filterQuery());

  function evidenceFor(taskKey) {
    let ev = evidences.get(taskKey);
    if (!ev) {
      ev = createTaskEvidence({ api: ctx.api, taskKey });
      evidences.set(taskKey, ev);
      if (evidences.size > EVIDENCE_CACHE) {
        const oldest = evidences.keys().next().value;
        evidences.get(oldest)?.stop();
        evidences.delete(oldest);
      }
    }
    if (activeEvidence && activeEvidence !== ev) activeEvidence.stop();
    activeEvidence = ev;
    return ev;
  }

  function releaseEvidence() {
    activeEvidence?.stop();
    activeEvidence = null;
  }

  function draftFor(id) {
    if (!drafts.has(id)) drafts.set(id, { picked: null, note: '' });
    return drafts.get(id);
  }

  // -- actions --------------------------------------------------------------

  async function runAction(entry, button) {
    // Running tasks have no attention item; a note to them only needs the task key.
    const item = entry.item ?? { id: entry.id, task_key: entry.task.task_key, since: null };
    const base = { action: button.action, itemId: item.id, since: item.since, text: button.text || undefined };
    if (button.text && button.text.length > MAX_TEXT) {
      results.set(entry.id, { ...base, status: 'error', error: new Error(`The text is ${button.text.length} characters; the limit is ${MAX_TEXT}.`) });
      render();
      return;
    }
    if (button.confirm && !window.confirm(button.confirm)) return;
    const useAttention = inboxKind(item) === 'attention' || button.action === 'resolve';
    if (!useAttention && !item.task_key) {
      results.set(entry.id, { ...base, status: 'error', error: new Error('This item has no task to act on.') });
      render();
      return;
    }
    results.set(entry.id, { ...base, status: 'sending' });
    render();
    const mock = () => mockActionMessage(entry, button.action, button.text);
    try {
      const res = useAttention
        ? await postAction('/api/actions/attention', { id: item.attention_id ?? item.id, action: button.action }, { mock })
        : await postAction('/api/actions/task', { task_key: item.task_key, action: button.action, ...(button.text ? { text: button.text } : {}) }, { mock });
      results.set(entry.id, { ...base, status: 'done', message: res.message, resumed: res.resumed, snapshot: entry, at: Date.now() });
      if (isMockMode()) handled.add(item.id);
      if (!entry.item) drafts.delete(entry.id);
      announce(res.message);
      ctx.loadOverview().catch(() => {});
    } catch (error) {
      results.set(entry.id, { ...base, status: 'error', error });
    }
    render();
    // Put the confirmation where the form was in view, so the outcome is never off-screen.
    if (results.get(entry.id)?.status === 'done' && selection === entry.id) {
      const el = document.getElementById('sent-confirm');
      el?.scrollIntoView({ block: 'nearest' });
      el?.focus({ preventScroll: true });
    }
  }

  /** Result that belongs to this attention item (not to an older question on the same task). */
  function resultForItem(entry) {
    const r = results.get(entry.id);
    return r && r.itemId === entry.item.id && r.since === entry.item.since ? r : null;
  }

  /** Recent success banner for a task view after the item left the inbox. */
  function recentResult(id) {
    const r = results.get(id);
    return r && r.status === 'done' && Date.now() - r.at < RESULT_TTL_MS ? r : null;
  }

  // -- render ---------------------------------------------------------------

  function detailFor(inbox) {
    const ov = ctx.overview;
    if (!ov) {
      releaseEvidence();
      return ctx.overviewError ? errorBlock(ctx.overviewError, () => ctx.loadOverview().catch(() => {})) : loadingBlock(6, 'Loading the inbox');
    }
    if (selection == null || selection === 'home') {
      releaseEvidence();
      ctx.setTitle(inbox.you.length ? `(${inbox.you.length}) Inbox` : 'Inbox');
      return renderHome({
        ov, inbox, repo: repo(), lastVisit: baseline, waiting: waitingByRepo(ov, { handled }), hrefFor,
        loopResult: (taskKey) => results.get(`loop:${taskKey}`) ?? null,
        onRunLoop: (l) => runAction({ id: `loop:${l.task_key}`, ref: l.loop_id, task: { task_key: l.task_key } }, {
          action: 'run_loop',
          confirm: `Run ${l.loop_id} in ${l.repo_id} now? It starts an agent as soon as one is free.`,
        }),
      });
    }
    let entry = inbox.entries.find((e) => e.id === selection) ?? null;
    let result = null;
    if (!entry) {
      // Handled here (mock) or filtered out: keep showing what was answered.
      const r = results.get(selection);
      if (r?.snapshot && r.status === 'done') entry = r.snapshot;
    }
    if (entry?.type === 'attention') {
      result = resultForItem(entry);
      ctx.setTitle(entry.ref);
      const ev = entry.taskKey ? evidenceFor(entry.taskKey) : null;
      if (!ev) releaseEvidence();
      const draft = draftFor(entry.id);
      return attentionDetail({
        entry,
        draft,
        result,
        evidence: ev,
        onPick: (option) => { draft.picked = option; clearError(entry.id); render(); },
        onNote: (value) => { draft.note = value; clearError(entry.id); render(); },
        onAction: (button) => runAction(entry, button),
      });
    }
    if (selection.startsWith('task:')) {
      const taskKey = selection.slice(5);
      const ev = evidenceFor(taskKey);
      ctx.setTitle(entry?.ref ?? taskKey);
      const draft = draftFor(selection);
      return taskDetail({
        entry,
        taskKey,
        evidence: ev,
        result: results.get(selection)?.status === 'done' ? recentResult(selection) : results.get(selection),
        generatedAt: ov.generated_at,
        draft,
        onNote: (value) => { draft.note = value; clearError(selection); render(); },
        onAction: entry?.task ? (button) => runAction(entry, button) : null,
      });
    }
    releaseEvidence();
    ctx.setTitle('Inbox');
    return goneDetail(hrefFor('home'));
  }

  function clearError(id) {
    if (results.get(id)?.status === 'error') results.delete(id);
  }

  function selectedUrl(inbox) {
    const entry = inbox.entries.find((e) => e.id === selection) ?? results.get(selection)?.snapshot;
    if (!entry) return null;
    return entry.item ? githubUrl(entry.item) : entry.task ? entry.task.pr_url || entry.task.issue_url || null : null;
  }

  function render() {
    const ov = ctx.overview;
    const inbox = buildInbox(ov, { repo: repo(), handled });
    const waiting = ov ? waitingByRepo(ov, { handled }) : new Map();
    const repoOptions = [
      { value: '', label: 'All repositories' },
      ...(ov?.repos ?? []).map((r) => {
        const n = waiting.get(r.repo_id) ?? 0;
        return { value: r.repo_id, label: n ? `${r.repo_id} (${n} waiting on you)` : r.repo_id };
      }),
    ];
    if (repo() && !repoOptions.some((o) => o.value === repo())) repoOptions.push({ value: repo(), label: repo() });
    const status = healthLine(ov, { repo: repo() });
    const homeSelected = selection === 'home' || selection == null;
    const showDetail = selection != null;
    const url = showDetail && selection !== 'home' ? selectedUrl(inbox) : null;

    ctx.draw(
      h(
        'div.inbox',
        { class: showDetail ? 'view-detail' : 'view-list' },
        renderSidebar({
          inbox,
          selection,
          repo: repo(),
          repoOptions,
          onRepo: (value) => ctx.setQuery({ repo: value }),
          homeStatus: status,
          homeTone: status === 'All healthy' || !ov ? null : 'warn',
          hrefFor,
          homeHref: hrefFor('home'),
          homeSelected,
          loading: !ov,
        }),
        h(
          'section.detail-pane',
          { id: 'detail', 'aria-label': 'Selected item' },
          h(
            'div.phone-bar',
            h('a.back', { href: hrefFor(null) }, h('span', { 'aria-hidden': 'true' }, '‹ '), 'Inbox'),
            url ? extLink(url, 'GitHub', { className: 'phone-gh' }) : null,
          ),
          h('div.detail-inner', detailFor(inbox)),
        ),
      ),
    );
    if (pendingFocus) {
      const id = pendingFocus;
      pendingFocus = null;
      requestAnimationFrame(() => focusTarget(id));
    }
  }

  function focusTarget(id) {
    if (id === '#detail') {
      document.getElementById('detail-title')?.focus({ preventScroll: true });
      return;
    }
    const row = [...document.querySelectorAll('#sidebar [data-entry]')].find((el) => el.dataset.entry === id);
    if (row) {
      row.focus({ preventScroll: true });
      row.scrollIntoView({ block: 'nearest' });
    }
  }

  function onRoute(route) {
    const next = selectionFromRoute(route);
    intended = undefined;
    if (next === selection) {
      render();
      return;
    }
    const previous = selection;
    selection = next;
    window.scrollTo(0, 0);
    if (isPhone()) pendingFocus = next == null ? (previous ?? 'home') : '#detail';
    render();
  }

  function step(delta) {
    const inbox = buildInbox(ctx.overview, { repo: repo(), handled });
    const order = visibleOrder(inbox, (key) => ui.get(`more:${key}`, false));
    const from = (intended !== undefined ? intended : selection) ?? 'home';
    const next = stepSelection(order, from, delta);
    if (!next) return;
    pendingFocus = next;
    if (next === from) {
      render();
      return;
    }
    intended = next;
    ctx.navigate(hrefFor(next));
  }

  async function refresh(change) {
    activeEvidence?.refresh(change);
    // The shell has just loaded the overview with GitHub details; only the evidence needs a refresh.
    if (change?.scope === 'github') return;
    try {
      await ctx.loadOverview();
    } catch {
      // shown in the panes
    }
  }

  return {
    refresh,
    render,
    onRoute,
    onOverview: render,
    step,
    destroy() {
      for (const ev of evidences.values()) ev.stop();
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', onHide);
      markVisit();
    },
  };
}

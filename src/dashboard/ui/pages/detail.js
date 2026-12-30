// Right pane of the inbox: an item that needs the user (the question, the
// context and a way to answer), or a read-only task (running, queued, done,
// stuck), each followed by the collapsed evidence.

import { h, timeEl, waitEl, elapsedEl } from '../lib/dom.js';
import { tag, extLink, markdownView, reasonView, levelGlyph, loadingBlock, errorBlock, lifecycleTag } from '../lib/components.js';
import { agentLabel, tokenSummary, tokenTitle, absTime, lifecycleMeta, taskRef } from '../lib/format.js';
import { errorMessage } from '../lib/api.js';
import {
  actionButtons, acceptsText, noteLabels, afterLine, leadLabel, githubRefs, itemLoopId, hasOptions, taskItemRef, activityIsCall,
} from '../lib/inbox.js';

const KNOWN_ACTIONS = ['reply', 'approve_plan', 'retry', 'resolve', 'close_issue', 'queue'];
export const MAX_TEXT = 8000;

function kindTag(t) {
  return tag(null, t.label, t.tone, { className: 'kind-tag' });
}

function ghLink(url, label = 'Open on GitHub') {
  return url ? extLink(url, label, { className: 'item-gh' }) : null;
}

/** Text with its `#12` references as links. */
function refText(text, entry) {
  return githubRefs(text, { repoId: entry.repoId, repos: entry.repos }).map((part) =>
    typeof part === 'string' ? part : extLink(part.url, part.label));
}

function banner(result) {
  return h('div.banner', { role: 'status', key: 'banner' }, h('span.banner-mark', { 'aria-hidden': 'true' }, '✓'), h('span', result.message));
}

/** Takes the place of the form once an action went through: what happened and what was sent. */
function sentBlock(result) {
  return h(
    'div.sent',
    { key: 'sent', id: 'sent-confirm', role: 'status', tabindex: '-1' },
    h('div.sent-head', h('span.banner-mark', { 'aria-hidden': 'true' }, '✓'), h('span', result.message)),
    result.text ? h('div.sent-body', h('p.sent-label', 'You sent'), h('p.sent-text', result.text)) : null,
  );
}

function factsGrid(rows) {
  const list = rows.filter(([, v]) => v != null && v !== false && v !== '');
  if (!list.length) return null;
  return h('dl.card.facts-grid', list.map(([k, v]) => h('div', { key: k }, h('dt', k), h('dd', v))));
}

/**
 * attentionDetail({ entry, draft, result, evidence, onPick, onNote, onAction, onSubmitKey })
 * `draft` = { picked, note }; `result` = { status: 'sending'|'done'|'error', action, message, error }.
 */
export function attentionDetail({ entry, draft, result, evidence, onPick, onNote, onAction }) {
  const item = entry.item;
  const kind = entry.kind;
  const actions = (item.actions ?? []).filter((a) => KNOWN_ACTIONS.includes(a));
  const options = hasOptions(item) ? item.question.options : [];
  const done = result?.status === 'done';
  const sending = result?.status === 'sending';
  const locked = done || sending;
  const url = entry.url;
  const buttons = actionButtons({ kind, actions, options, picked: draft.picked, note: draft.note, loop: itemLoopId(item) !== null });
  const labels = noteLabels(kind, actions, options.length > 0);
  const reviewLink = kind === 'code_review' && url ? h('a.btn.primary', { href: url, target: '_blank', rel: 'noopener noreferrer' }, 'Review on GitHub', h('span', { 'aria-hidden': 'true' }, ' ↗'), h('span.sr-only', ' (opens in a new tab)')) : null;

  const primary = () => buttons.find((b) => !b.disabled);
  const form = done
    ? sentBlock(result)
    : actions.length
    ? h(
        'form.answer',
        {
          key: 'answer',
          'aria-label': 'Your answer',
          on: { submit: (e) => { e.preventDefault(); const b = primary(); if (b && !locked) onAction(b); } },
        },
        options.length
          ? h(
              'div.options',
              { role: 'group', 'aria-label': 'Options' },
              options.map((o, i) =>
                h(
                  'button.option',
                  {
                    key: `opt-${i}`,
                    type: 'button',
                    'aria-pressed': draft.picked === o ? 'true' : 'false',
                    disabled: locked || null,
                    on: { click: () => onPick(draft.picked === o ? null : o) },
                  },
                  h('span.radio', { 'aria-hidden': 'true' }),
                  h('span.option-label', o),
                ),
              ),
            )
          : null,
        acceptsText(actions, kind)
          ? h(
              'div.note',
              h('label.note-label', { for: 'reply-note' }, labels.label),
              h('textarea.control.reply', {
                id: 'reply-note',
                rows: '3',
                maxlength: String(MAX_TEXT),
                placeholder: labels.placeholder || null,
                value: draft.note,
                disabled: locked || null,
                'aria-describedby': 'after-line',
                on: {
                  input: (e) => onNote(e.currentTarget.value),
                  keydown: (e) => {
                    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                      e.preventDefault();
                      const b = primary();
                      if (b && !locked) onAction(b);
                    }
                  },
                },
              }),
              locked ? null : h('span.note-hint.small.muted', { 'aria-hidden': 'true' }, `${/Mac|iPhone|iPad/.test(navigator.platform || '') ? '⌘' : 'Ctrl'}+Enter sends`),
            )
          : null,
        h(
          'div.action-bar',
          reviewLink,
          buttons.map((b) =>
            h(
              'button.btn',
              {
                key: `act-${b.action}`,
                type: 'button',
                class: b.primary ? 'primary' : null,
                disabled: b.disabled || locked || null,
                'aria-describedby': 'after-line',
                on: { click: () => onAction(b) },
              },
              sending && result.action === b.action ? 'Sending…' : b.label,
            ),
          ),
        ),
        result?.status === 'error'
          ? h('p.form-error', { role: 'alert', key: 'err' }, levelGlyph('bad', { label: 'Error' }), ' ', `Not sent: ${errorMessage(result.error)}`)
          : null,
        h('p.after', { id: 'after-line' }, afterLine(item, actions)),
      )
    : h(
        'div.answer.no-actions',
        { key: 'answer' },
        reviewLink ? h('div.action-bar', reviewLink) : null,
        h('p.after', { id: 'after-line' }, afterLine(item, [])),
      );

  const telegram = item.telegram_notified_at
    ? h('span', { title: `Delivered ${absTime(item.telegram_notified_at)}` }, '· also sent to Telegram')
    : null;
  return h(
    'article.item',
    { key: `item:${entry.id}`, class: actions.length || reviewLink ? 'has-bar' : null },
    h(
      'div.item-meta',
      kindTag(entry.tag),
      h('span', entry.ref),
      entry.since ? h('span', '· ', entry.group === 'you' ? waitEl(entry.since, 'waiting ') : timeEl(entry.since)) : null,
      telegram,
      h('span.item-gh-wrap', ghLink(url)),
    ),
    h('h1.item-title', { id: 'detail-title', tabindex: '-1' }, refText(entry.title, entry)),
    h(
      'section.ask',
      { 'aria-labelledby': 'ask-lead' },
      h('p.lead', { id: 'ask-lead' }, leadLabel(item)),
      h('p.headline', refText(entry.glance, entry)),
      contextBlock(item, entry),
    ),
    form,
    item.task_key && evidence ? evidence.render({ timelineOpen: !actions.length && entry.group === 'stuck' }) : null,
  );
}

function contextBlock(item, entry) {
  const parts = [];
  if (item.context && item.context.trim()) parts.push(markdownView(item.context, { className: 'context' }));
  else if (item.detail && item.detail.trim() && item.detail.trim() !== entry.glance) parts.push(h('p.context', refText(item.detail, entry)));
  if (item.question?.reason) parts.push(h('p.small.muted', 'Paused because: ', reasonView(item.question.reason)));
  return parts.length ? h('div.context-wrap', parts) : null;
}

/**
 * Read-only detail for a running, queued, finished or otherwise known task.
 * `entry` may be null when the task is not in the overview; then `evidence` data is used.
 */
export function taskDetail({ entry, taskKey, evidence, result, generatedAt, draft, onNote, onAction }) {
  const data = evidence?.data ?? null;
  const t = entry?.task ?? data?.task ?? null;
  if (!t) {
    if (evidence?.error) {
      return h(
        'article.item',
        { key: `item:task:${taskKey}` },
        h('h1.item-title', { id: 'detail-title', tabindex: '-1' }, taskKey),
        errorBlock(evidence.error),
        h('p', h('a', { href: '#/home' }, 'Back to Home')),
      );
    }
    return h('article.item', { key: `item:task:${taskKey}` }, h('h1.sr-only', { id: 'detail-title', tabindex: '-1' }, 'Loading task'), loadingBlock(6, 'Loading task'));
  }
  const type = entry?.type ?? 'task';
  const url = t.pr_url || t.issue_url || null;
  let tagEl;
  let lead;
  let headline;
  let context = null;
  let facts = [];
  let since = null;
  let headlineMono = false;

  if (type === 'running') {
    const r = t;
    const start = r.started_at ?? (r.elapsed_ms != null && generatedAt ? new Date(Date.parse(generatedAt) - r.elapsed_ms).toISOString() : null);
    tagEl = kindTag(entry.tag);
    lead = entry.stalled ? 'May be stalled' : 'Doing now';
    headline = r.last_activity?.trim() || 'Working; no output yet.';
    headlineMono = Boolean(r.last_activity) && activityIsCall(r);
    if (entry.stalled) context = h('p.context', entry.stalled.detail ?? entry.stalled.title);
    since = r.last_activity_at ? waitEl(r.last_activity_at, 'active ') : null;
    facts = [
      ['Agent', agentLabel(r.agent_provider, r.agent_mode)],
      ['Elapsed', start ? elapsedEl(start) : null],
      ['Attempt', r.attempt != null ? String(r.attempt) : null],
      ['Pull request', r.pr_number != null ? extLink(r.pr_url, `#${r.pr_number}`) ?? `#${r.pr_number}` : null],
      ['Tokens', r.usage ? h('span', { title: tokenTitle(r.usage) }, tokenSummary(r.usage)) : null],
    ];
  } else if (type === 'upcoming') {
    tagEl = kindTag(entry.tag);
    lead = 'Up next';
    if (t.lifecycle === 'retrying') {
      headline = ['Retrying ', t.retry_not_before ? timeEl(t.retry_not_before) : 'soon', t.attempt != null ? `, attempt ${t.attempt + 1}` : '', '.'];
      context = t.retry_reason || t.last_error ? h('p.context', 'Last attempt: ', reasonView(t.retry_reason ?? t.last_error)) : null;
    } else {
      headline = 'Waiting for a free agent.';
      context = t.epic_progress ? h('p.context', `Part of an epic: ${t.epic_progress}.`) : null;
    }
    since = h('span', 'queued ', timeEl(t.updated_at));
  } else if (type === 'done') {
    tagEl = kindTag(entry.tag);
    lead = 'Done';
    headline = ['Finished ', timeEl(t.updated_at), t.pr_number != null ? ` with PR #${t.pr_number}` : '', '.'];
    facts = [['Pull request', t.pr_number != null ? extLink(t.pr_url, `#${t.pr_number}`) ?? `#${t.pr_number}` : null], ['Agent', t.agent_provider ? agentLabel(t.agent_provider, t.agent_mode) : null]];
  } else {
    tagEl = lifecycleTag(t.lifecycle, { className: 'kind-tag' });
    const meta = lifecycleMeta(t.lifecycle);
    lead = t.lifecycle === 'failed' || t.lifecycle === 'blocked' ? 'Why it stopped' : t.lifecycle === 'closed' ? 'Done' : meta.label;
    headline = t.last_error ? 'The last attempt ended with an error.' : t.pause_reason ? 'The task is paused.' : t.lifecycle === 'closed' ? 'Finished.' : `${meta.label}.`;
    context = t.last_error ? h('pre.code.error-text.context-pre', t.last_error) : t.pause_reason ? h('p.context', reasonView(t.pause_reason)) : null;
    since = h('span', 'updated ', timeEl(t.updated_at));
  }

  const ref = taskItemRef(t) || taskRef(t);
  // A running task takes a note: it is saved now and the task is queued again when this run ends.
  const sending = result?.status === 'sending';
  const note = draft?.note ?? '';
  const noteButton = { action: 'reply', label: 'Send note', text: note.trim() || undefined };
  const noteForm = type === 'running' && onAction
    ? h(
        'form.answer',
        { key: 'answer', 'aria-label': 'Note for the agent', on: { submit: (e) => { e.preventDefault(); if (noteButton.text && !sending) onAction(noteButton); } } },
        h(
          'div.note',
          h('label.note-label', { for: 'reply-note' }, 'Note for the agent'),
          h('textarea.control.reply', {
            id: 'reply-note',
            rows: '3',
            maxlength: String(MAX_TEXT),
            placeholder: 'Something it should know or do next',
            value: note,
            disabled: sending || null,
            'aria-describedby': 'after-line',
            on: {
              input: (e) => onNote(e.currentTarget.value),
              keydown: (e) => {
                if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                  e.preventDefault();
                  if (noteButton.text && !sending) onAction(noteButton);
                }
              },
            },
          }),
        ),
        h(
          'div.action-bar',
          h('button.btn.primary', { type: 'button', disabled: !noteButton.text || sending || null, 'aria-describedby': 'after-line', on: { click: () => onAction(noteButton) } }, sending ? 'Sending…' : 'Send note'),
        ),
        result?.status === 'error'
          ? h('p.form-error', { role: 'alert', key: 'err' }, levelGlyph('bad', { label: 'Error' }), ' ', `Not sent: ${errorMessage(result.error)}`)
          : null,
        h('p.after', { id: 'after-line' }, `Your note is saved on ${ref} now. The agent has not seen it mid-run; the task is queued again when this run finishes.`),
      )
    : null;
  return h(
    'article.item',
    { key: `item:task:${t.task_key}`, class: noteForm ? 'has-bar' : null },
    h('div.item-meta', tagEl, h('span', ref), since ? h('span', '· ', since) : null, h('span.item-gh-wrap', ghLink(url))),
    h('h1.item-title', { id: 'detail-title', tabindex: '-1' }, t.title ?? t.loop_id ?? t.task_key),
    result?.status === 'done' && !noteForm ? banner(result) : null,
    h('section.ask', h('p.lead', lead), h('p.headline', { class: headlineMono ? 'mono' : null, title: headlineMono ? headline : null }, headline), context),
    factsGrid(facts),
    result?.status === 'done' && noteForm ? sentBlock(result) : null,
    noteForm,
    evidence ? evidence.render({ timelineOpen: true, outputOpen: type === 'running' }) : null,
  );
}

/** Shown when a `#/notice/...` address no longer matches anything. */
export function goneDetail(homeHref) {
  return h(
    'article.item',
    { key: 'item:gone' },
    h('h1.item-title', { id: 'detail-title', tabindex: '-1' }, 'This item is no longer in the inbox'),
    h('p.context', 'It was handled or cleared since this link was made. ', h('a', { href: homeHref }, 'Go to Home'), '.'),
  );
}

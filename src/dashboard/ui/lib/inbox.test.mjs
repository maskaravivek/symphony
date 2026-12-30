import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  inboxKind, inboxGroup, itemTag, itemGlance, itemRef, itemTitle, githubUrl, githubRefs, itemLoopId, buildInbox, waitingByRepo, stepSelection,
  composeReply, actionButtons, acceptsText, afterLine, briefSentence, healthLine, repoStateLine, sinceLastLooked, joinList, loopState, activityIsCall,
} from './inbox.js';

const overview = JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'mock', 'overview.json'), 'utf8'));

const att = (over = {}) => ({
  id: 'x', reason: 'needs_info', level: 'warn', repo_id: 'pantry', task_key: 'pantry/311', title: 'Add scanning: needs info', detail: null,
  issue_number: 311, issue_url: 'https://gh/i/311', pr_number: null, pr_url: null, workspace_path: null, since: '2026-11-10T13:00:00.000Z', ...over,
});

test('inboxKind uses kind, else derives it from the reason', () => {
  assert.equal(inboxKind(att({ kind: 'plan_approval' })), 'plan_approval');
  assert.equal(inboxKind(att()), 'question');
  assert.equal(inboxKind(att({ reason: 'loop_question' })), 'question');
  assert.equal(inboxKind(att({ reason: 'ready_for_review' })), 'code_review');
  assert.equal(inboxKind(att({ reason: 'merge_blocked' })), 'code_review');
  assert.equal(inboxKind(att({ reason: 'waiting_human' })), 'handoff');
  assert.equal(inboxKind(att({ reason: 'retry_exhausted' })), 'failed');
  assert.equal(inboxKind(att({ reason: 'storage_blocked' })), 'system');
  assert.equal(inboxKind(att({ kind: 'nonsense', reason: 'provider_backoff' })), 'system');
});

test('inboxGroup puts answerable things under Needs you, failures and machine problems under Stuck, limits on Home only', () => {
  assert.equal(inboxGroup(att()), 'you');
  assert.equal(inboxGroup(att({ kind: 'attention', reason: 'waiting_human' })), 'you');
  assert.equal(inboxGroup(att({ kind: 'failed' })), 'stuck');
  assert.equal(inboxGroup(att({ kind: 'system', reason: 'storage_blocked' })), 'stuck');
  assert.equal(inboxGroup(att({ kind: 'system', reason: 'provider_backoff' })), 'limits');
  assert.equal(inboxGroup(att({ kind: 'system', reason: 'dispatch_deferred' })), 'limits');
});

test('itemTag labels every kind with text', () => {
  assert.deepEqual(itemTag(att({ kind: 'question', question: { text: 'Q?', options: ['a', 'b'], reason: null } })).label, 'Quick pick');
  assert.equal(itemTag(att({ kind: 'question', question: { text: 'Q?', options: [], reason: null } })).label, 'Question');
  assert.equal(itemTag(att({ kind: 'question' })).label, 'Question');
  assert.equal(itemTag(att({ kind: 'plan_approval' })).label, 'Plan approval');
  assert.equal(itemTag(att({ kind: 'grooming_decision' })).label, 'Grooming decision');
  assert.equal(itemTag(att({ kind: 'code_review' })).label, 'Code review');
  assert.equal(itemTag(att({ kind: 'handoff' })).label, 'Handoff');
  assert.equal(itemTag(att({ kind: 'failed' })).label, 'Failed');
  assert.equal(itemTag(att({ kind: 'attention' })).label, 'Attention');
  assert.equal(itemTag(att({ kind: 'system', reason: 'storage_blocked', level: 'bad' })).label, 'Low disk');
  assert.equal(itemTag(att({ kind: 'system', reason: 'storage_blocked', level: 'bad' })).tone, 'bad');
});

test('itemGlance prefers the question, then required action, then detail, then title', () => {
  assert.equal(itemGlance(att({ question: { text: ' Merge? ', options: [], reason: null }, detail: 'd' })), 'Merge?');
  assert.equal(itemGlance(att({ required_action: 'Reconnect the app', detail: 'd' })), 'Reconnect the app');
  assert.equal(itemGlance(att({ detail: 'Some detail' })), 'Some detail');
  assert.equal(itemGlance(att({ title: 'Add scanning: needs info' })), 'Add scanning');
});

test('itemRef and itemTitle', () => {
  assert.equal(itemRef(att()), 'pantry #311');
  assert.equal(itemRef(att({ kind: 'code_review', pr_number: 82 })), 'pantry PR #82');
  assert.equal(itemRef(att({ issue_number: null, pr_number: 5 })), 'pantry PR #5');
  assert.equal(itemRef(att({ task_key: 'docs-site/loop/weekly-link-check', repo_id: 'docs-site', issue_number: null })), 'docs-site loop');
  assert.equal(itemRef(att({ task_key: null, issue_number: null })), 'pantry');
  assert.equal(itemRef(att({ task_key: null, issue_number: null, repo_id: null })), 'Symphony');
  assert.equal(itemTitle(att({ task_key: 'docs-site/loop/weekly-link-check', title: 'weekly-link-check has a question' })), 'weekly-link-check');
  assert.equal(githubUrl(att({ pr_url: 'https://gh/p/1' })), 'https://gh/p/1');
  assert.equal(githubUrl(att()), 'https://gh/i/311');
});

test('buildInbox groups the mock overview and shows each task once', () => {
  const inbox = buildInbox(overview);
  const ids = inbox.entries.map((e) => e.id);
  assert.equal(new Set(ids).size, ids.length, 'no duplicate ids');
  assert.equal(inbox.entries.length, inbox.you.length + inbox.stuck.length + inbox.running.length + inbox.next.length + inbox.done.length);
  assert.ok(inbox.you.some((e) => e.id === 'task:pantry/311' && e.tag.label === 'Quick pick'));
  assert.ok(inbox.you.some((e) => e.id === 'notice:attention:att_80aa'), 'global attention items use notice ids');
  assert.ok(inbox.stuck.some((e) => e.id === 'task:mdedit/1144'));
  assert.ok(inbox.limits.some((e) => e.item.reason === 'provider_backoff'));
  // symphony/203 is both handed off and in recent_done: it shows only under Needs you.
  assert.ok(inbox.you.some((e) => e.id === 'task:symphony/203'));
  assert.ok(!inbox.done.some((e) => e.id === 'task:symphony/203'));
  // A stalled run stays under Running with a Stalled tag.
  const stalled = inbox.running.find((e) => e.id === 'task:atlas-api/79');
  assert.equal(stalled?.tag.label, 'Stalled');
  assert.ok(!inbox.stuck.some((e) => e.item.reason === 'stale_run'));
});

test('buildInbox filters by repository but keeps global items, and hides handled ones', () => {
  const inbox = buildInbox(overview, { repo: 'pantry' });
  assert.ok(inbox.entries.every((e) => e.repoId === 'pantry' || e.repoId == null));
  assert.ok(inbox.you.some((e) => e.repoId == null));
  const handled = buildInbox(overview, { handled: new Set(['needs_info:pantry/311']) });
  assert.ok(!handled.entries.some((e) => e.id === 'task:pantry/311'));
  assert.deepEqual(buildInbox(null).entries, []);
});

test('waitingByRepo counts what waits on the user', () => {
  const counts = waitingByRepo(overview);
  assert.equal(counts.get('pantry'), 2);
  assert.equal(counts.has('ledger'), true);
  assert.equal(waitingByRepo(overview, { handled: new Set(['needs_info:pantry/311']) }).get('pantry'), 1);
});

test('stepSelection moves through the sidebar and clamps at the ends', () => {
  const order = ['home', 'a', 'b'];
  assert.equal(stepSelection(order, null, 1), 'a');
  assert.equal(stepSelection(order, 'home', -1), 'home');
  assert.equal(stepSelection(order, 'a', 1), 'b');
  assert.equal(stepSelection(order, 'b', 1), 'b');
  assert.equal(stepSelection(order, 'gone', 1), 'home');
  assert.equal(stepSelection([], 'a', 1), null);
});

test('composeReply joins the picked option and the note', () => {
  assert.equal(composeReply('Merge by UPC', ''), 'Merge by UPC');
  assert.equal(composeReply(null, '  my words '), 'my words');
  assert.equal(composeReply('Merge by UPC', 'and add a test'), 'Merge by UPC\n\nand add a test');
  assert.equal(composeReply(null, '   '), '');
});

test('actionButtons for a reply follow what is picked or typed', () => {
  const opts = ['Merge by UPC', 'New rows'];
  let [b] = actionButtons({ kind: 'question', actions: ['reply'], options: opts });
  assert.deepEqual([b.label, b.disabled, b.primary], ['Pick an option or write a reply', true, true]);
  [b] = actionButtons({ kind: 'question', actions: ['reply'], options: opts, picked: 'New rows' });
  assert.deepEqual([b.label, b.disabled, b.text], ['Answer "New rows" and resume', false, 'New rows']);
  [b] = actionButtons({ kind: 'question', actions: ['reply'], options: opts, note: 'neither' });
  assert.deepEqual([b.label, b.text], ['Send reply and resume', 'neither']);
  [b] = actionButtons({ kind: 'question', actions: ['reply'], options: opts, picked: 'New rows', note: 'why' });
  assert.equal(b.text, 'New rows\n\nwhy');
  [b] = actionButtons({ kind: 'question', actions: ['reply'] });
  assert.equal(b.label, 'Write a reply to send');
});

test('actionButtons for plans, retries, resolve and code review', () => {
  const plan = actionButtons({ kind: 'plan_approval', actions: ['approve_plan', 'reply'] });
  assert.deepEqual(plan.map((b) => [b.action, b.label, b.disabled, b.primary]), [['approve_plan', 'Approve plan', false, true], ['reply', 'Send as feedback', true, false]]);
  const planNote = actionButtons({ kind: 'plan_approval', actions: ['approve_plan', 'reply'], note: 'split it' });
  assert.equal(planNote[0].text, 'split it');
  assert.equal(planNote[1].disabled, false);
  assert.equal(actionButtons({ kind: 'failed', actions: ['retry'] })[0].label, 'Retry');
  assert.equal(actionButtons({ kind: 'failed', actions: ['retry'] })[0].text, undefined);
  assert.deepEqual(actionButtons({ kind: 'failed', actions: ['retry'], note: 'await it' }).map((b) => [b.label, b.text]), [['Retry with this hint', 'await it']]);
  assert.deepEqual(actionButtons({ kind: 'attention', actions: ['resolve', 'retry'] }).map((b) => [b.action, b.primary]), [['retry', true], ['resolve', false]]);
  const review = actionButtons({ kind: 'code_review', actions: ['reply'] });
  assert.deepEqual([review[0].label, review[0].primary, review[0].disabled], ['Send back with feedback', false, true]);
  assert.deepEqual(actionButtons({ kind: 'handoff', actions: [] }), []);
  assert.equal(acceptsText(['resolve']), false);
  // Triage reminders: queueing leads; closing and dismissing never do, and closing asks first.
  const triage = actionButtons({ kind: 'attention', actions: ['queue', 'close_issue', 'resolve'] });
  assert.deepEqual(triage.map((b) => [b.action, b.label, b.primary]), [['queue', 'Queue for an agent', true], ['close_issue', 'Close issue', false], ['resolve', 'Dismiss', false]]);
  assert.ok(triage[1].confirm);
  // A question done elsewhere: Close issue sits beside the reply and carries the typed note.
  const closable = actionButtons({ kind: 'question', actions: ['reply', 'close_issue'], note: 'fixed in #9' });
  assert.deepEqual(closable.map((b) => [b.action, b.primary, b.text]), [['reply', true, 'fixed in #9'], ['close_issue', false, 'fixed in #9']]);
  assert.equal(actionButtons({ kind: 'failed', actions: ['close_issue'] })[0].primary, true);
  assert.match(afterLine({ kind: 'question', repo_id: 'pantry', issue_number: 311, task_key: 'pantry/311' }, ['reply', 'close_issue']), /resumes.*Close issue closes it on GitHub without requeueing/);
  assert.match(afterLine({ kind: 'attention', attention_id: 'a' }, ['resolve']), /only removes this reminder.*nothing on GitHub/);
  assert.equal(acceptsText(['retry']), true);
  assert.equal(acceptsText(['retry', 'resolve'], 'attention'), false);
  assert.equal(actionButtons({ kind: 'attention', actions: ['retry'], note: 'ignored' })[0].text, undefined);
});

test('afterLine says what will happen', () => {
  assert.match(afterLine(att(), ['reply']), /posted as a comment on pantry #311/);
  assert.match(afterLine(att({ task_key: 'docs-site/loop/weekly-link-check', repo_id: 'docs-site', issue_number: null }), ['reply']), /weekly-link-check loop/);
  assert.match(afterLine(att({ kind: 'code_review' }), []), /GitHub/);
  assert.match(afterLine(att({ kind: 'system', reason: 'storage_blocked' }), []), /Nothing to answer/);
});

test('Home sentences', () => {
  assert.equal(joinList(['a']), 'a');
  assert.equal(joinList(['a', 'b', 'c']), 'a, b and c');
  assert.equal(briefSentence({ you: 1, stuck: 2, running: 3, repos: 7 }), '1 thing needs you, 2 stuck, and 3 running across 7 repositories.');
  assert.equal(briefSentence({ you: 0, stuck: 0, running: 0, repos: 1, repo: 'pantry' }), 'Nothing needs you, 0 stuck, and 0 running in pantry.');
  const line = healthLine(overview);
  assert.match(line, /^\d+ things off: /);
  assert.equal(healthLine({ orchestrator: { alive: true, level: 'ok', shutting_down: false }, repos: [] }), 'All healthy');
  assert.equal(healthLine({ orchestrator: { alive: false, level: 'bad', shutting_down: false }, repos: [] }), '1 thing off: orchestrator not running');
  assert.deepEqual(repoStateLine({ enabled: true, flags: [] }), { text: 'Healthy', level: 'ok' });
  assert.deepEqual(repoStateLine({ enabled: false, flags: [] }), { text: 'Disabled', level: 'ok' });
  assert.deepEqual(repoStateLine({ enabled: true, flags: [{ kind: 'pool_exhausted', level: 'warn', message: 'Full' }] }), { text: 'Full', level: 'ok' });
  assert.deepEqual(
    repoStateLine({ enabled: true, flags: [{ kind: 'dispatch_deferred', level: 'warn', message: 'Deferred' }, { kind: 'storage_blocked', level: 'bad', message: 'Disk low' }] }),
    { text: 'Disk low (+1 more)', level: 'bad' },
  );
});

test('sinceLastLooked counts what changed after the last visit', () => {
  const now = Date.parse('2026-11-10T15:00:00.000Z');
  const lastVisit = '2026-11-10T13:00:00.000Z';
  const recentDone = [{ updated_at: '2026-11-10T14:00:00.000Z' }, { updated_at: '2026-11-10T14:30:00.000Z' }, { updated_at: '2026-11-10T12:00:00.000Z' }];
  const attention = [
    att({ id: 'q', since: '2026-11-10T14:10:00.000Z' }),
    att({ id: 'f', kind: 'failed', since: '2026-11-10T14:20:00.000Z' }),
    att({ id: 'l', kind: 'system', reason: 'provider_backoff', repo_id: 'pantry', title: 'Codex usage limit reached', since: '2026-11-10T14:40:00.000Z' }),
    att({ id: 'old', since: '2026-11-10T10:00:00.000Z' }),
  ];
  assert.equal(
    sinceLastLooked({ lastVisit, now, recentDone, attention }),
    'Since you last looked, 2h ago: 2 tasks finished, 1 new thing needs you, 1 task failed and pantry: codex usage limit reached.',
  );
  assert.equal(sinceLastLooked({ lastVisit: null, now, recentDone, attention }), null);
  assert.equal(sinceLastLooked({ lastVisit: '2026-11-10T14:59:00.000Z', now, recentDone, attention }), null);
  assert.equal(sinceLastLooked({ lastVisit: 'garbage', now, recentDone, attention }), null);
});

test('loopState', () => {
  const now = Date.parse('2026-11-10T15:00:00.000Z');
  assert.equal(loopState({ status: 'agent-running' }, now).next, 'running');
  assert.equal(loopState({ status: 'paused' }, now).level, 'warn');
  assert.equal(loopState({ status: 'failed' }, now).next, 'stopped');
  assert.equal(loopState({ status: 'completed', next_due_at: '2026-11-10T14:00:00.000Z' }, now).next, 'due');
  assert.equal(loopState({ status: 'completed', next_due_at: '2026-11-10T16:00:00.000Z' }, now).next, 'scheduled');
  assert.equal(loopState({ status: 'never-run', next_due_at: null }, now).next, 'none');
});

test('a running card leads with its issue title; the latest action goes underneath', () => {
  const ov = { running: [
    { repo_id: 'myaarti', task_key: 'myaarti/73', issue_number: 73, title: 'Move jobs to self-hosted runners', last_activity: "Bash: cd /tmp/_pool_1; python3 - <<'EOF'", last_activity_kind: 'tool', last_activity_at: '2026-12-06T22:00:00.000Z' },
    { repo_id: 'pantry', task_key: 'pantry/9', issue_number: 9, title: 'Fix paste', last_activity: 'Running the paste tests next.', last_activity_kind: 'message' },
    { repo_id: 'atlas', task_key: 'atlas/5', issue_number: 5, title: 'Old log', last_activity: '$ yarn test' },
  ] };
  const [tool, message, legacy] = buildInbox(ov).running;
  assert.equal(tool.glance, 'Move jobs to self-hosted runners');
  assert.equal(tool.activity, "Bash: cd /tmp/_pool_1; python3 - <<'EOF'");
  assert.equal(tool.activityMono, true);
  assert.equal(message.activityMono, false);
  assert.equal(legacy.activityMono, true, 'older data without a kind still spots a $ command');
  assert.equal(activityIsCall({ last_activity: 'Bash: ls' }), false, 'without a kind only $ marks a command');
});

test('GitHub references in card text become links to the right repository', () => {
  const repos = [{ repo_id: 'mdedit', owner: 'acme', repo: 'mdedit' }, { repo_id: 'site', owner: 'acme', repo: 'pdfkit.app' }, { repo_id: 'local', owner: null, repo: null }];
  const refs = (text, repoId = 'mdedit') => githubRefs(text, { repoId, repos });
  const urls = (text, repoId) => refs(text, repoId).filter((p) => typeof p !== 'string').map((p) => p.url);
  assert.deepEqual(refs('On #2203, approve it'), ['On ', { label: '#2203', url: 'https://github.com/acme/mdedit/issues/2203' }, ', approve it']);
  assert.deepEqual(urls('PR #7 (site#8), pdfkit.app#9 and other/tool#10.'), [
    'https://github.com/acme/mdedit/issues/7', 'https://github.com/acme/pdfkit.app/issues/8',
    'https://github.com/acme/pdfkit.app/issues/9', 'https://github.com/other/tool/issues/10',
  ]);
  for (const text of ['color #112233', 'page#top', '#0', 'https://x.test/a#12', '#12px', 'unknown#4', 'no refs', '']) assert.deepEqual(urls(text), [], text);
  assert.deepEqual(urls('#5', 'local'), [], 'a repository without a GitHub name');
  assert.deepEqual(urls('#5', null), [], 'an item without a repository');
  assert.equal(refs('a #1 b unknown#2 c').map((p) => p.label ?? p).join(''), 'a #1 b unknown#2 c', 'no text is lost');
});

test('a loop reminder links to GitHub when it names exactly one issue', () => {
  const repos = [{ repo_id: 'mdedit', owner: 'acme', repo: 'mdedit' }];
  const url = (over) => buildInbox({ repos, attention: [att({
    kind: 'attention', reason: 'waiting_human', repo_id: 'mdedit', task_key: 'mdedit/loop/weekly-growth', issue_number: null, issue_url: null, ...over,
  })] }).entries[0].url;
  assert.equal(url({ title: 'Only pageviews (#2203)', required_action: 'On #2203, approve or decline' }), 'https://github.com/acme/mdedit/issues/2203');
  assert.equal(url({ title: 'Two choices', required_action: 'Pick #1 or #2' }), null);
  assert.equal(url({ title: 'Nothing named', required_action: 'Sign in' }), null);
  assert.equal(url({ title: 'See #5', issue_url: 'https://gh/i/4' }), 'https://gh/i/4', 'the saved address wins');
  assert.equal(url({ kind: 'failed', title: 'Failed after #5' }), null, 'only reminders guess from text');
});

test('a loop card offers to run the loop again and says that is all it does', () => {
  const card = att({ kind: 'attention', attention_id: 'a', task_key: 'mdedit/loop/weekly-growth', issue_number: null });
  assert.equal(itemLoopId(card), 'weekly-growth');
  assert.equal(itemLoopId(att()), null);
  assert.equal(itemLoopId({}), null);
  const labels = (over) => actionButtons({ kind: 'failed', actions: ['retry'], loop: true, ...over }).map((b) => [b.action, b.label]);
  assert.deepEqual(labels({ kind: 'attention' }), [['retry', 'Run loop again']]);
  assert.deepEqual(labels({ note: 'skip Ahrefs' }), [['retry', 'Run loop again with this hint']]);
  assert.match(afterLine(card, ['resolve', 'retry']), /whole weekly-growth loop again.*does not approve or answer.*Dismiss only/);
  assert.match(afterLine({ ...card, kind: 'failed' }, ['retry']), /weekly-growth loop again.*with your hint/);
  assert.match(afterLine(att({ kind: 'failed' }), ['retry']), /^A retry posts your hint/, 'issue cards keep Retry');
});

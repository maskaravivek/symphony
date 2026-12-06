import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import { attentionDirFor, markAttentionNotified, raiseAttention, resolveAttention } from '../../attention/attention.js';
import { EpisodeStore } from '../../episodes/episodeStore.js';
import type { LoopSummary, TaskSummary } from '../dashboardTypes.js';
import { writeRunState, type RunState } from '../runState.js';
import {
  CONTEXT_MAX_CHARS,
  dashboardTaskKey,
  excerptFromMessage,
  inboxKindAndActions,
  localMidnight,
  stripPauseBlock,
  trimContext,
  type InboxSubject, attentionFromStore, withoutCoveredReminders } from './inbox.js';
import { loadOverviewState } from './overviewState.js';
import { resolveDashboardSources } from './sources.js';
import { createDashboardFixture, fixtureRunState, FIXTURE_NOW } from './testFixtures.js';

const PAUSED_MESSAGE = `I looked at the login flow.

**Two ways forward** with different trade-offs.

SYMPHONY_PAUSE
reason: product decision
question: Should expired sessions redirect to /login or show a modal?
options:
- Redirect
- Modal
END_SYMPHONY_PAUSE
`;

async function writeSessionMessage(workspace: string, text: string): Promise<string> {
  const dir = path.join(workspace, '.symphony', 'runs', '2026-11-10T11-00-00-000Z-1-sess-1');
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, 'last_message.md');
  await fs.writeFile(file, text, 'utf8');
  return file;
}

async function patchRunState(workspace: string, patch: Partial<RunState>): Promise<void> {
  const file = path.join(workspace, '.symphony', 'run.json');
  const state = JSON.parse(await fs.readFile(file, 'utf8')) as RunState;
  await writeRunState(workspace, { ...state, ...patch });
}

test('overview items carry kind, actions, the agent question and its last message', async () => {
  const fixture = await createDashboardFixture();
  // #3 is paused for needs-info: give it a last message with a pause block.
  const dedicated = path.join(fixture.workspaceRoot, 'acme_widget_3');
  await patchRunState(dedicated, { last_message_path: await writeSessionMessage(dedicated, PAUSED_MESSAGE) });
  // #11 is a finished planning run waiting for approval.
  const planning = path.join(fixture.workspaceRoot, 'acme_widget_11');
  await writeRunState(
    planning,
    fixtureRunState(planning, {
      issue_number: 11,
      issue_id: 'issue-11',
      issue_identifier: 'acme/widget#11',
      issue_url: 'https://github.test/acme/widget/issues/11',
      issue_title: 'Issue 11',
      labels: ['ready-for-human', 'planning'],
      workflow_state: 'ready-for-human',
      status: 'completed',
      agent_mode: 'planning',
      codex_mode: 'planning',
      session_id: 'sess-11',
      updated_at: FIXTURE_NOW.toISOString(),
    }),
  );
  await patchRunState(planning, { last_message_path: await writeSessionMessage(planning, `## Plan\n\n1. Do A\n2. Do B\n`) });

  const sources = await resolveDashboardSources({ config: fixture.configPath, fresh: true });
  const overview = await loadOverviewState(sources, { now: FIXTURE_NOW });
  const byReason = (reason: string, key?: string) => overview.attention.find((item) => item.reason === reason && (!key || item.task_key === key))!;

  const question = byReason('needs_info');
  assert.equal(question.kind, 'question');
  assert.deepEqual(question.actions, ['reply', 'close_issue']);
  assert.deepEqual(question.question, { text: 'Should expired sessions redirect to /login or show a modal?', options: ['Redirect', 'Modal'], reason: 'product decision' });
  assert.equal(question.context, 'I looked at the login flow.\n\n**Two ways forward** with different trade-offs.');
  assert.equal(question.attention_id, null);

  const plan = byReason('waiting_human', 'x/11');
  assert.equal(plan.kind, 'plan_approval');
  assert.deepEqual(plan.actions, ['approve_plan', 'reply', 'close_issue']);
  assert.equal(plan.context, '## Plan\n\n1. Do A\n2. Do B');
  assert.equal(plan.question, null);

  const failed = byReason('retry_exhausted');
  assert.equal(failed.kind, 'failed');
  assert.deepEqual(failed.actions, ['retry', 'close_issue']);
  assert.equal(failed.context, null, 'no last message recorded');

  // #1 is still running, so its merge block cannot be answered from here.
  const merge = byReason('merge_blocked');
  assert.equal(merge.kind, 'code_review');
  assert.deepEqual(merge.actions, []);

  for (const reason of ['dispatch_deferred', 'protected_workspace']) {
    assert.equal(byReason(reason).kind, 'system');
    assert.deepEqual(byReason(reason).actions, []);
  }
  assert.ok(overview.attention.every((item) => item.kind && Array.isArray(item.actions)));
});

test('a needs-info task whose issue is blocked gets no reply action, and an unparseable message gives a null question', async () => {
  const fixture = await createDashboardFixture();
  const dedicated = path.join(fixture.workspaceRoot, 'acme_widget_3');
  await patchRunState(dedicated, {
    labels: ['needs-info', 'blocked'],
    last_message_path: await writeSessionMessage(dedicated, 'Stopped. SYMPHONY_PAUSE without a question'),
  });
  const sources = await resolveDashboardSources({ config: fixture.configPath, fresh: true });
  const overview = await loadOverviewState(sources, { now: FIXTURE_NOW });
  const item = overview.attention.find((entry) => entry.task_key === 'x/3' && entry.kind === 'question')!;
  // Blocked: no reply, but the issue can still be closed when the work was done elsewhere.
  assert.deepEqual(item.actions, ['close_issue']);
  assert.equal(item.question, null);
});

test('open attention store items join the overview with resolve and retry actions', async () => {
  const fixture = await createDashboardFixture();
  const dir = attentionDirFor(fixture.configPath);
  const withTask = await raiseAttention(
    dir,
    { kind: 'connection', summary: 'PostHog is not connected', action: 'Connect PostHog, then retry.', source: { type: 'agent', repo_id: 'x', ref: 'acme/widget#1', url: 'https://github.test/acme/widget/issues/1', task_key: 'x#1' } },
    new Date(FIXTURE_NOW.getTime() - 3 * 60_000),
  );
  await markAttentionNotified(dir, withTask.id, FIXTURE_NOW);
  await raiseAttention(dir, { kind: 'failure', summary: 'Loop daily keeps failing', action: 'Check the loop logs.', source: { type: 'loop', repo_id: 'x', ref: 'daily', task_key: 'x#loop:daily' } }, FIXTURE_NOW);
  await raiseAttention(dir, { kind: 'deadline', summary: 'Renew the certificate', action: 'Renew it before Friday.', source: { type: 'system' } }, FIXTURE_NOW);
  const resolved = await raiseAttention(dir, { kind: 'other', summary: 'Old', action: 'Nothing', source: { type: 'system' } }, FIXTURE_NOW);
  await resolveAttention(dir, resolved.id, 'done', FIXTURE_NOW);

  const sources = await resolveDashboardSources({ config: fixture.configPath, fresh: true });
  const overview = await loadOverviewState(sources, { now: FIXTURE_NOW });
  const store = overview.attention.filter((item) => item.kind === 'attention');
  assert.equal(store.length, 3, 'resolved items are left out');
  assert.equal(overview.totals.attention, 5 + 3);

  const connection = store.find((item) => item.attention_id === withTask.id)!;
  assert.equal(connection.id, `attention:${withTask.id}`);
  assert.equal(connection.reason, 'waiting_human');
  assert.equal(connection.title, 'PostHog is not connected');
  assert.equal(connection.detail, 'Connect PostHog, then retry.');
  assert.equal(connection.required_action, 'Connect PostHog, then retry.');
  assert.equal(connection.task_key, 'x/1');
  assert.equal(connection.repo_id, 'x');
  assert.equal(connection.issue_number, 1);
  assert.equal(connection.issue_url, 'https://github.test/acme/widget/issues/1');
  assert.equal(connection.since, withTask.first_seen);
  assert.equal(connection.telegram_notified_at, FIXTURE_NOW.toISOString());
  assert.deepEqual(connection.actions, ['resolve', 'retry']);

  const loop = store.find((item) => item.title === 'Loop daily keeps failing')!;
  assert.equal(loop.task_key, 'x/loop/daily');
  assert.equal(loop.level, 'bad');
  assert.deepEqual(loop.actions, ['resolve', 'retry']);

  const deadline = store.find((item) => item.title === 'Renew the certificate')!;
  assert.equal(deadline.task_key, null);
  assert.deepEqual(deadline.actions, ['resolve']);
  assert.equal(deadline.telegram_notified_at, null);

  // The store item for x/1 must not swallow the merge block on the same task.
  assert.ok(overview.attention.some((item) => item.reason === 'merge_blocked' && item.task_key === 'x/1'));
});

test('today counts workflow outcomes and merges since local midnight', async () => {
  const fixture = await createDashboardFixture();
  const store = new EpisodeStore(path.join(fixture.workspaceRoot, '.symphony', 'episodes.sqlite'));
  const now = FIXTURE_NOW.toISOString();
  try {
    store.append({ repo_id: 'x', episode_id: 'pr-9', event: 'merge.merged', payload: { pr_number: 9 }, created_at: now });
    store.append({ repo_id: 'x', episode_id: 'acme/widget#8:attempt:1', event: 'workflow.completed', payload: { issue_number: 8 }, created_at: now });
    store.append({ repo_id: 'x', episode_id: 'acme/widget#9:attempt:1', event: 'workflow.completed', payload: { issue_number: 9 }, created_at: now });
    store.append({ repo_id: 'x', episode_id: 'acme/widget#3:attempt:1', event: 'workflow.paused', payload: { issue_number: 3 }, created_at: now });
  } finally {
    store.close();
  }
  const sources = await resolveDashboardSources({ config: fixture.configPath, fresh: true });
  const overview = await loadOverviewState(sources, { now: FIXTURE_NOW });
  const midnight = localMidnight(FIXTURE_NOW);
  // The fixture's own events: #2 failed 90 minutes ago and #4 merged two days ago.
  const failedToday = FIXTURE_NOW.getTime() - 90 * 60_000 >= midnight.getTime() ? 1 : 0;
  assert.deepEqual(overview.today, { since: midnight.toISOString(), merged: 1, completed: 2, failed: failedToday, paused: 1 });
});

test('today is null when no episode store exists', async () => {
  const fixture = await createDashboardFixture();
  await fs.rm(path.join(fixture.workspaceRoot, '.symphony', 'episodes.sqlite'));
  const sources = await resolveDashboardSources({ config: fixture.configPath, fresh: true });
  const overview = await loadOverviewState(sources, { now: FIXTURE_NOW });
  assert.equal(overview.today, null);
});

function task(overrides: Partial<TaskSummary>): TaskSummary {
  return {
    task_key: 'x/1', kind: 'issue', lifecycle: 'waiting-human', repo_id: 'x', issue_number: 1, issue_identifier: 'acme/widget#1', issue_url: null, loop_id: null,
    title: null, status: 'completed', labels: ['ready-for-human'], feature_labels: [], agent_provider: 'codex', agent_mode: 'autonomous', attempt: 1,
    pr_number: null, pr_url: null, updated_at: '2026-01-05T00:00:00.000Z', last_error: null, retry_not_before: null, retry_reason: null, pause_reason: null,
    workspace_path: '/w/_pool_1', stale: false, epic_progress: null, ...overrides,
  };
}

function subject(taskOverrides: Partial<TaskSummary>, runOverrides: Partial<RunState> = {}, ignoredLabels: string[] = []): InboxSubject {
  const summary = task(taskOverrides);
  return {
    task: summary,
    run: fixtureRunState('/w/_pool_1', { status: summary.status as RunState['status'], workflow_state: 'ready-for-human', ...runOverrides }),
    loop: null,
    loopRun: null,
    ignoredLabels,
  };
}

test('waiting_human items are told apart by the run: plan, grooming, review, handoff', () => {
  const kind = (reason: Parameters<typeof inboxKindAndActions>[0]['reason'], s: InboxSubject, pr: number | null = null) => inboxKindAndActions({ reason, pr_number: pr }, s);
  assert.deepEqual(kind('waiting_human', subject({ agent_mode: 'planning' })), { kind: 'plan_approval', actions: ['approve_plan', 'reply'] });
  assert.deepEqual(kind('waiting_human', subject({ agent_mode: 'grooming', kind: 'grooming' })), { kind: 'grooming_decision', actions: ['reply'] });
  assert.deepEqual(kind('waiting_human', subject({ pr_number: 5 })), { kind: 'code_review', actions: ['reply'] });
  assert.deepEqual(kind('waiting_human', subject({ status: 'paused', pause_reason: 'interactive', labels: ['interactive'] })), { kind: 'handoff', actions: [] });
  // A ready-for-human run that is not finished yet cannot be resumed.
  assert.deepEqual(kind('waiting_human', subject({ status: 'retry-wait' }), 5), { kind: 'code_review', actions: [] });
  assert.deepEqual(kind('waiting_human', subject({ status: 'retry-wait' })), { kind: 'handoff', actions: [] });
  // Labels that make resume() refuse remove the actions but keep the kind.
  assert.deepEqual(kind('waiting_human', subject({ agent_mode: 'planning', labels: ['ready-for-human', 'wontfix'] })), { kind: 'plan_approval', actions: [] });
  assert.deepEqual(kind('waiting_human', subject({ labels: ['ready-for-human', 'on-hold'] }), 5), { kind: 'code_review', actions: ['reply'] });
  assert.deepEqual(kind('waiting_human', subject({ labels: ['ready-for-human', 'on-hold'] }, {}, ['on-hold']), 5), { kind: 'code_review', actions: [] });

  assert.deepEqual(kind('review_blocked', subject({ lifecycle: 'review-blocked', labels: ['ready-for-human', 'symphony-review:blocking'] })), { kind: 'code_review', actions: ['reply'] });
  assert.deepEqual(kind('review_error', subject({ lifecycle: 'review-error' })), { kind: 'code_review', actions: [] });
  assert.deepEqual(kind('merge_blocked', { task: null, run: null, loop: null, loopRun: null, ignoredLabels: [] }, 5), { kind: 'code_review', actions: [] });
  assert.deepEqual(kind('failed', subject({ lifecycle: 'failed', status: 'failed', labels: ['symphony-failed'] })), { kind: 'failed', actions: ['retry'] });
  assert.deepEqual(kind('stale_run', subject({ status: 'agent-running' })), { kind: 'system', actions: [] });
});

test('loop items offer reply or retry only when the loop run state can be resumed', () => {
  const loop = { task_key: 'x/loop/daily', loop_id: 'daily', enabled: true } as LoopSummary;
  const loopRun = (status: RunState['status']) => fixtureRunState('/w/_loops/daily', { loop_id: 'daily', issue_number: null, status });
  const s = (run: RunState | null): InboxSubject => ({ task: null, run: null, loop, loopRun: run, ignoredLabels: [] });
  assert.deepEqual(inboxKindAndActions({ reason: 'loop_question', pr_number: null }, s(loopRun('paused'))), { kind: 'question', actions: ['reply'] });
  assert.deepEqual(inboxKindAndActions({ reason: 'loop_failed', pr_number: null }, s(loopRun('failed'))), { kind: 'failed', actions: ['retry'] });
  // Derived from episodes only (run.json cleaned up): requestLoopResume would find nothing to resume.
  assert.deepEqual(inboxKindAndActions({ reason: 'loop_failed', pr_number: null }, s(null)), { kind: 'failed', actions: [] });
});

test('pause blocks are stripped, context is trimmed, and bridge task keys convert', () => {
  assert.equal(stripPauseBlock('Intro\n\n```\nSYMPHONY_PAUSE\nquestion: Why?\nEND_SYMPHONY_PAUSE\n```\n\nOutro'), 'Intro\n\nOutro');
  assert.equal(stripPauseBlock('Text\nSYMPHONY_PAUSE\nquestion: unterminated'), 'Text');
  assert.equal(stripPauseBlock('Mentions SYMPHONY_PAUSE inline and keeps going'), 'Mentions SYMPHONY_PAUSE inline and keeps going');
  const long = Array.from({ length: 200 }, (_, i) => `line ${i} ${'x'.repeat(20)}`).join('\n');
  const trimmed = trimContext(long);
  assert.ok(trimmed.length <= CONTEXT_MAX_CHARS + 2);
  assert.ok(trimmed.endsWith('\n…'));
  assert.equal(excerptFromMessage('').context, null);

  assert.deepEqual(dashboardTaskKey('x#12'), { task_key: 'x/12', repo_id: 'x', issue_number: 12 });
  assert.deepEqual(dashboardTaskKey('acme/widget#loop:daily'), { task_key: 'acme/widget/loop/daily', repo_id: 'acme/widget', issue_number: null });
  assert.equal(dashboardTaskKey('x#weird'), null);
  assert.equal(dashboardTaskKey(null), null);
});

test('a triage reminder from the store offers queue, close and dismiss with dashboard wording', () => {
  const item = attentionFromStore({
    id: 'abcdef0123', key: 'decision:triage:mdedit#2024', kind: 'decision', summary: 'mdedit#2024 is priority:p1 but nobody has queued it',
    action: 'Reply to queue it for an agent, groom it, lower its priority or close it (or say what you want done). Reply "done" to dismiss.',
    deadline: null, source: { type: 'task', repo_id: 'mdedit', ref: 'mdedit#2024', url: 'https://github.com/mangoappstudio/mdedit/issues/2024' },
    status: 'open', first_seen: '2026-07-08T10:00:00.000Z', last_seen: '2026-07-08T10:00:00.000Z', count: 1, notified_at: null, resolved_at: null, resolution: null,
  });
  assert.deepEqual(item.actions, ['queue', 'close_issue', 'resolve']);
  assert.equal(item.issue_number, 2024);
  assert.doesNotMatch(item.required_action ?? '', /Reply/);
  assert.match(item.required_action ?? '', /queue it for an agent, close it, or dismiss/);
});

test('an agent reminder linked to its issue offers dismiss and retry and points at the issue', () => {
  const base = {
    id: '35c60402e9', key: 'permission:github-runner-registration-ai-photographer', kind: 'permission' as const,
    summary: 'No self-hosted runner is registered, so issue #34 is blocked.', action: 'Register the runner.', deadline: null,
    status: 'open' as const, first_seen: '2026-12-05T20:38:24.666Z', last_seen: '2026-12-05T20:38:24.666Z', count: 1,
    notified_at: null, resolved_at: null, resolution: null,
  };
  const source = { type: 'task' as const, repo_id: 'ai-photographer', ref: 'maskaravivek/ai-photographer#34', url: 'https://github.com/maskaravivek/ai-photographer/issues/34' };
  const linked = attentionFromStore({ ...base, source: { ...source, task_key: 'ai-photographer#34' } });
  assert.deepEqual(linked.actions, ['resolve', 'retry']);
  assert.equal(linked.task_key, 'ai-photographer/34');
  assert.equal(linked.issue_number, 34);
  assert.equal(linked.issue_url, source.url);
  // Items raised before the link existed still offer only dismiss, but still name their issue.
  const unlinked = attentionFromStore({ ...base, source });
  assert.deepEqual(unlinked.actions, ['resolve']);
  assert.equal(unlinked.issue_number, 34);
});

test('a reminder about a task that already has a question waiting is left out', () => {
  const reminder = (id: string, ref: string, task_key?: string) => attentionFromStore({
    id, key: `permission:${id}`, kind: 'permission', summary: 'No self-hosted runner', action: 'Create a registration token',
    deadline: null, source: { type: 'task', repo_id: 'markdownlist', ref, url: null, task_key },
    status: 'open', first_seen: '2026-12-05T20:00:00.000Z', last_seen: '2026-12-05T20:00:00.000Z', count: 1,
    notified_at: null, resolved_at: null, resolution: null,
  });
  const question = { ...reminder('q', 'x'), id: 'needs_info:markdownlist/28', kind: 'question' as const, task_key: 'markdownlist/28', issue_number: 28, attention_id: undefined };
  const items = [
    question,
    reminder('old', 'mangoappstudio/markdownlist#28'),
    reminder('linked', 'mangoappstudio/markdownlist#28', 'markdownlist#28'),
    reminder('other', 'mangoappstudio/markdownlist#30'),
  ];
  assert.deepEqual(withoutCoveredReminders(items).map((item) => item.id), ['needs_info:markdownlist/28', 'attention:other']);
  assert.deepEqual(withoutCoveredReminders(items.slice(1)).map((item) => item.id), ['attention:old', 'attention:linked', 'attention:other'], 'without a question every reminder stays');
});

test('a reminder about a task handed to the user folds into its card and lends it its action', () => {
  const reminder = (id: string, action: string, key = `decision:${id}`) => attentionFromStore({
    id, key, kind: 'decision', summary: 'Issue #48 is from a stale run', action,
    deadline: null, source: { type: 'task', repo_id: 'taskdrop', ref: 'mangoappstudio/taskdrop#48', url: 'https://github.com/mangoappstudio/taskdrop/issues/48' },
    status: 'open', first_seen: '2026-12-06T06:00:00.000Z', last_seen: '2026-12-06T06:00:00.000Z', count: 1,
    notified_at: null, resolved_at: null, resolution: null,
  });
  const handoff = { ...reminder('h', 'x'), id: 'waiting_human:taskdrop/48', reason: 'waiting_human' as const, kind: 'code_review' as const, task_key: 'taskdrop/48', issue_number: 48, attention_id: undefined, required_action: null, detail: null };
  const items = [
    handoff,
    reminder('advice', 'Close #48 by hand, or run the release workflow.'),
    reminder('triage', 'ignored', 'decision:triage:taskdrop#48'),
  ];
  const result = withoutCoveredReminders(items);
  assert.deepEqual(result.map((item) => item.id), ['waiting_human:taskdrop/48']);
  assert.equal(result[0]!.required_action, 'Close #48 by hand, or run the release workflow.', 'the triage reminder adds nothing');
  assert.equal(handoff.required_action, null, 'the input item is not changed');
  const blocked = { ...handoff, id: 'merge_blocked:taskdrop:5', reason: 'merge_blocked' as const };
  assert.equal(withoutCoveredReminders([blocked, items[1]!]).length, 2, 'a merge block is its own problem and keeps the reminder');
});

test('attention blocks are stripped from the context like pause blocks', () => {
  const text = 'I could not fix this.\n\nSYMPHONY_ATTENTION\nkind: connection\nsummary: token expired\nEND_SYMPHONY_ATTENTION\n\nSYMPHONY_PAUSE\nquestion: Reply when done?\nEND_SYMPHONY_PAUSE\n';
  assert.equal(stripPauseBlock(text), 'I could not fix this.');
});

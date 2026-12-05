import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import { DashboardGithubCache } from './githubCache.js';
import { loadOverviewState, orchestratorHealth, recentDoneTasks, sortAttention, upcomingLoops, upcomingTasks } from './overviewState.js';
import { resolveDashboardSources } from './sources.js';
import type { LoopSummary, TaskSummary } from '../dashboardTypes.js';
import { createDashboardFixture, FIXTURE_NOW } from './testFixtures.js';

test('loadOverviewState builds orchestrator health, attention, running and repo summaries', async () => {
  const fixture = await createDashboardFixture();
  const sources = await resolveDashboardSources({ config: fixture.configPath, fresh: true });
  const overview = await loadOverviewState(sources, { now: FIXTURE_NOW });

  assert.equal(overview.source.kind, 'config');
  assert.equal(overview.orchestrator.alive, true);
  assert.equal(overview.orchestrator.level, 'ok');
  assert.equal(overview.orchestrator.running_agents, 1);

  assert.equal(overview.running.length, 1);
  const running = overview.running[0]!;
  assert.equal(running.task_key, 'x/1');
  assert.equal(running.elapsed_ms, 5 * 60_000);
  assert.equal(running.artifacts.agent_log, path.join(fixture.sessionDir, 'agent.jsonl'));
  assert.equal(running.last_activity, 'Reading the code');
  assert.equal(running.usage?.output_tokens, 20);

  const reasons = overview.attention.map((item) => item.reason);
  assert.deepEqual([...reasons].sort(), ['dispatch_deferred', 'merge_blocked', 'needs_info', 'protected_workspace', 'retry_exhausted'].sort());
  assert.equal(overview.attention[0]!.reason, 'retry_exhausted', 'bad items first');
  const merge = overview.attention.find((item) => item.reason === 'merge_blocked')!;
  assert.equal(merge.pr_number, 5);
  assert.equal(merge.task_key, 'x/1');
  assert.equal(merge.detail, 'check is not successful: test (in_progress); requires 1 review');
  assert.match(overview.attention.find((item) => item.reason === 'dispatch_deferred')!.detail ?? '', /1 deferral/);

  assert.equal(overview.repos.length, 1);
  assert.equal(overview.epics.length, 1);
  assert.deepEqual(overview.totals, { repos: 1, running: 1, queued: 0, retrying: 0, attention: 5, attention_bad: 1 });
  assert.ok(Array.isArray(overview.upcoming));
  assert.ok(Array.isArray(overview.recent_done));
  assert.ok(overview.recent_done.every((task) => task.lifecycle === 'closed'));

  assert.deepEqual(overview.loops.map((loop) => loop.loop_id), ['daily']);
  assert.equal(overview.loops[0]!.enabled, true);
  assert.equal(overview.loops[0]!.next_due_at, new Date(FIXTURE_NOW.getTime() - 70 * 60_000 + 86_400_000).toISOString());
});

test('a paused or failed loop run state clears next_due_at, since the orchestrator will not retrigger it', async () => {
  const fixture = await createDashboardFixture();
  const loopRun = path.join(fixture.workspaceRoot, '_loops', 'daily', '.symphony', 'run.json');
  const state = JSON.parse(await fs.readFile(loopRun, 'utf8')) as Record<string, unknown>;
  await fs.writeFile(loopRun, JSON.stringify({ ...state, status: 'failed', last_error: 'exit 1', updated_at: FIXTURE_NOW.toISOString() }), 'utf8');
  const sources = await resolveDashboardSources({ config: fixture.configPath, fresh: true });
  const overview = await loadOverviewState(sources, { now: FIXTURE_NOW });
  assert.equal(overview.loops.length, 1);
  assert.equal(overview.loops[0]!.status, 'failed');
  assert.equal(overview.loops[0]!.next_due_at, null);
});

test('upcomingLoops lists enabled loops soonest first and drops disabled ones', () => {
  const loop = (overrides: Partial<LoopSummary>): LoopSummary => ({
    task_key: 'x/loop/a', repo_id: 'x', loop_id: 'a', description: null, run_requested: false, status: 'completed', enabled: true, interval_ms: 86_400_000,
    last_started_at: null, last_finished_at: null, next_due_at: null, last_outcome: null, attempt: null, pause_reason: null, last_error: null,
    workspace_path: '/w/_loops/a', artifacts: { prompt: null, agent_log: null, agent_stderr: null, last_message: null, verification: null, manifest: null },
    ...overrides,
  });
  const loops = [
    loop({ task_key: 'x/loop/later', loop_id: 'later', next_due_at: '2026-01-06T10:00:00.000Z' }),
    loop({ task_key: 'x/loop/question', loop_id: 'question', status: 'paused', pause_reason: 'needs input', next_due_at: null }),
    loop({ task_key: 'y/loop/soon', repo_id: 'y', loop_id: 'soon', next_due_at: '2026-01-06T01:00:00.000Z' }),
    loop({ task_key: 'x/loop/off', loop_id: 'off', enabled: false, next_due_at: '2026-01-05T00:00:00.000Z' }),
    loop({ task_key: 'x/loop/running', loop_id: 'running', status: 'agent-running', next_due_at: '2026-01-06T01:00:00.000Z' }),
  ];
  assert.deepEqual(upcomingLoops(loops).map((entry) => entry.task_key), ['x/loop/running', 'y/loop/soon', 'x/loop/later', 'x/loop/question']);
});

test('upcoming and recent_done pick the right lifecycles in dispatch and recency order', () => {
  const task = (overrides: Partial<TaskSummary>): TaskSummary => ({
    task_key: 'x/1', kind: 'issue', lifecycle: 'queued', repo_id: 'x', issue_number: 1, issue_identifier: 'x#1', issue_url: null, loop_id: null,
    title: null, status: 'queued', labels: [], feature_labels: [], agent_provider: null, agent_mode: null, attempt: null, pr_number: null, pr_url: null,
    updated_at: '2026-01-05T00:00:00.000Z', last_error: null, retry_not_before: null, retry_reason: null, pause_reason: null, workspace_path: null,
    stale: false, epic_progress: null, ...overrides,
  });
  const tasks = [
    task({ task_key: 'x/1', updated_at: '2026-01-05T00:00:00.000Z' }),
    task({ task_key: 'x/2', updated_at: '2026-01-04T00:00:00.000Z' }),
    task({ task_key: 'x/3', lifecycle: 'retrying', retry_not_before: '2026-01-06T00:10:00.000Z' }),
    task({ task_key: 'x/4', lifecycle: 'retrying', retry_not_before: '2026-01-06T00:05:00.000Z' }),
    task({ task_key: 'x/loop/l', kind: 'loop', lifecycle: 'queued' }),
    task({ task_key: 'x/5', lifecycle: 'running' }),
    task({ task_key: 'x/6', lifecycle: 'closed', updated_at: '2026-01-05T12:00:00.000Z' }),
    task({ task_key: 'x/7', lifecycle: 'closed', updated_at: '2026-01-06T00:00:00.000Z' }),
    task({ task_key: 'x/8', lifecycle: 'closed', updated_at: '2025-12-01T00:00:00.000Z' }),
    task({ task_key: 'x/loop/old', kind: 'loop', lifecycle: 'closed', updated_at: '2026-01-06T00:00:00.000Z' }),
  ];
  assert.deepEqual(upcomingTasks(tasks).map((entry) => entry.task_key), ['x/4', 'x/3', 'x/2', 'x/1']);
  assert.deepEqual(recentDoneTasks(tasks, new Date('2026-01-06T12:00:00.000Z')).map((entry) => entry.task_key), ['x/7', 'x/6']);
});

test('orchestrator missing or old heartbeat is reported as down', async () => {
  const fixture = await createDashboardFixture();
  const sources = await resolveDashboardSources({ config: fixture.configPath, fresh: true });
  const missing = orchestratorHealth(null, sources, 0, FIXTURE_NOW);
  assert.equal(missing.alive, false);
  assert.equal(missing.level, 'bad');

  await fs.rm(path.join(fixture.root, '.symphony', 'heartbeat.json'));
  const overview = await loadOverviewState(sources, { now: FIXTURE_NOW });
  assert.equal(overview.attention[0]!.reason, 'orchestrator_down');

  const old = orchestratorHealth(
    {
      version: 1,
      pid: process.pid,
      started_at: FIXTURE_NOW.toISOString(),
      updated_at: new Date(FIXTURE_NOW.getTime() - 23 * 60_000).toISOString(),
      mode: 'config',
      source_path: fixture.configPath,
      polling_interval_ms: 60_000,
      max_concurrent_agents: 4,
      repo_ids: ['x'],
      shutting_down: false,
    },
    sources,
    0,
    FIXTURE_NOW,
  );
  assert.equal(old.alive, false);
  assert.equal(old.message, 'Heartbeat is 23m old');
});

test('sortAttention orders bad, warn, ok then newest first and dedupes ids', () => {
  const item = (id: string, level: 'ok' | 'warn' | 'bad', since: string) => ({
    id,
    reason: 'failed' as const,
    level,
    repo_id: null,
    task_key: null,
    title: id,
    detail: null,
    issue_number: null,
    issue_url: null,
    pr_number: null,
    pr_url: null,
    workspace_path: null,
    since,
  });
  const sorted = sortAttention([item('a', 'ok', '2026-01-03'), item('b', 'warn', '2026-01-01'), item('c', 'bad', '2026-01-01'), item('d', 'warn', '2026-01-02'), item('b', 'bad', '2026-01-09')]);
  assert.deepEqual(sorted.map((entry) => entry.id), ['c', 'd', 'b', 'a']);
});

test('GitHub enrichment comes from the cache and failures surface as github_backoff', async () => {
  const fixture = await createDashboardFixture();
  const sources = await resolveDashboardSources({ config: fixture.configPath, fresh: true });
  const ok = new DashboardGithubCache({
    clientFactory: () => ({
      listOpenPullRequests: async () => [],
      fetchIssueOrPullRequestByNumber: async (number) => ({
        id: `issue-${number}`,
        identifier: `acme/widget#${number}`,
        number,
        title: `Fresh title ${number}`,
        description: null,
        priority: null,
        state: 'open',
        workflow_state: number === 1 ? 'agent-running' : null,
        branch_name: null,
        url: `https://github.test/acme/widget/issues/${number}`,
        labels: number === 1 ? ['agent-running'] : [],
        assignees: [],
        milestone: null,
        blocked_by: [],
        pull_requests: [],
        created_at: null,
        updated_at: null,
        ready_for_agent_labeled_at: null,
      }),
    }),
  });
  const enriched = await loadOverviewState(sources, { now: FIXTURE_NOW, github: ok });
  assert.equal(enriched.running[0]!.title, 'Fresh title 1');
  // GitHub knows there are no open PRs, so the old merge block is not shown.
  assert.equal(enriched.attention.some((item) => item.reason === 'merge_blocked'), false);

  const failing = new DashboardGithubCache({
    clientFactory: () => ({
      listOpenPullRequests: async () => {
        throw new Error('GitHub is down');
      },
      fetchIssueOrPullRequestByNumber: async () => {
        throw new Error('GitHub is down');
      },
    }),
  });
  const degraded = await loadOverviewState(sources, { now: FIXTURE_NOW, github: failing });
  const flag = degraded.repos[0]!.flags.find((entry) => entry.kind === 'github_backoff');
  assert.match(flag?.message ?? '', /GitHub is down/);
  assert.ok(degraded.attention.some((item) => item.reason === 'github_backoff'));
  assert.equal(degraded.running[0]!.title, 'Issue 1', 'falls back to local titles');
});

test('a merge block folds into the task that is already waiting for a human', () => {
  const base = { repo_id: 'x', issue_number: 1, issue_url: null, workspace_path: null } as const;
  const waiting = {
    ...base, id: 'waiting_human:x/1', reason: 'waiting_human' as const, level: 'ok' as const, task_key: 'x/1',
    title: '#1 Fix login: waiting for human', detail: 'PR #5', pr_number: 5, pr_url: null, since: '2026-01-01',
  };
  const blocked = {
    ...base, id: 'merge_blocked:x:5', reason: 'merge_blocked' as const, level: 'warn' as const, task_key: 'x/1',
    title: 'PR #5 Fix login: merge blocked', detail: 'required verification evidence is missing: test', pr_number: 5, pr_url: 'https://example.test/pr/5', since: '2026-01-02',
  };
  const other = { ...blocked, id: 'merge_blocked:x:6', task_key: 'x/2', pr_number: 6 };
  const sorted = sortAttention([waiting, blocked, other]);
  assert.deepEqual(sorted.map((item) => item.id), ['merge_blocked:x:6', 'waiting_human:x/1']);
  const folded = sorted.find((item) => item.id === 'waiting_human:x/1')!;
  assert.equal(folded.detail, 'PR #5 · merge blocked: required verification evidence is missing: test');
  assert.equal(folded.pr_url, 'https://example.test/pr/5');
  assert.equal(folded.since, '2026-01-02');
});

test('disabled loops never raise attention or repo flags, even after a failure', async () => {
  const fixture = await createDashboardFixture();
  const workflow = await fs.readFile(fixture.workflowPath, 'utf8');
  await fs.writeFile(fixture.workflowPath, workflow.replace('    prompt: Tidy up\n', '    prompt: Tidy up\n    enabled: false\n'), 'utf8');
  const loopRun = path.join(fixture.workspaceRoot, '_loops', 'daily', '.symphony', 'run.json');
  const state = JSON.parse(await fs.readFile(loopRun, 'utf8')) as Record<string, unknown>;
  await fs.writeFile(loopRun, JSON.stringify({ ...state, status: 'failed', last_error: 'exit 1', updated_at: FIXTURE_NOW.toISOString() }), 'utf8');

  const sources = await resolveDashboardSources({ config: fixture.configPath, fresh: true });
  const overview = await loadOverviewState(sources, { now: FIXTURE_NOW });
  assert.equal(overview.attention.some((item) => item.reason === 'loop_failed'), false);
  assert.equal(overview.repos[0]!.flags.some((flag) => flag.kind === 'loop_failed'), false);
});

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import { loadRepoLocalState, lifecycleFor } from './localState.js';
import { resolveDashboardSources } from './sources.js';
import { createDashboardFixture, fixtureRunState, FIXTURE_NOW } from './testFixtures.js';

test('resolveDashboardSources mirrors loadBoardState repo resolution', async () => {
  const fixture = await createDashboardFixture();
  const config = await resolveDashboardSources({ config: fixture.configPath, fresh: true });
  assert.equal(config.source.kind, 'config');
  assert.equal(config.control_dir, fixture.root);
  assert.equal(config.polling_interval_ms, 60_000);
  assert.deepEqual(config.repos.map((repo) => repo.repo_id), ['x']);
  assert.equal(config.repos[0]!.workflow_path, fixture.workflowPath);
  assert.deepEqual(config.allowed_roots, [fixture.workspaceRoot]);

  const workflow = await resolveDashboardSources({ workflow: fixture.workflowPath, fresh: true });
  assert.equal(workflow.source.kind, 'workflow');
  assert.deepEqual(workflow.repos.map((repo) => repo.repo_id), ['default']);
  assert.equal(workflow.repos[0]!.workspace_root, fixture.workspaceRoot);
});

test('lifecycleFor maps board columns and retry-wait', () => {
  const base = fixtureRunState('/tmp/w');
  assert.equal(lifecycleFor(base, ['closed']), 'running');
  assert.equal(lifecycleFor({ ...base, status: 'retry-wait', labels: ['ready-for-agent'], workflow_state: 'ready-for-agent' }, ['closed']), 'retrying');
  assert.equal(lifecycleFor({ ...base, status: 'cancelled', labels: [], workflow_state: null }, ['closed']), 'cancelled');
  assert.equal(lifecycleFor({ ...base, status: 'failed', labels: [], workflow_state: null }, ['closed']), 'failed');
  assert.equal(lifecycleFor({ ...base, status: 'completed', issue_state: 'closed' }, ['closed']), 'closed');
});

test('loadRepoLocalState reads tasks, slots, loops, retries, epics and flags from disk only', async () => {
  const fixture = await createDashboardFixture();
  const sources = await resolveDashboardSources({ config: fixture.configPath, fresh: true });
  const local = await loadRepoLocalState(sources.repos[0]!, { now: FIXTURE_NOW });

  const byKey = new Map(local.tasks.map((task) => [task.task_key, task]));
  assert.equal(byKey.get('x/1')?.lifecycle, 'running');
  assert.equal(byKey.get('x/1')?.stale, false);
  assert.equal(byKey.get('x/1')?.pr_number, 5, 'PR linked from the merge.blocked episode');
  assert.equal(byKey.get('x/2')?.lifecycle, 'failed');
  assert.equal(byKey.get('x/3')?.lifecycle, 'needs-info');
  assert.equal(byKey.get('x/10')?.kind, 'epic');
  assert.equal(byKey.get('x/10')?.epic_progress, '1/2');
  assert.equal(byKey.get('x/loop/daily')?.kind, 'loop');

  const slots = new Map(local.slots.map((slot) => [slot.name, slot]));
  assert.equal(slots.get('_pool_1')?.state, 'running');
  assert.equal(slots.get('_pool_2')?.state, 'failed');
  assert.equal(slots.get('_pool_3')?.state, 'protected');
  assert.equal(slots.get('acme_widget_3')?.kind, 'dedicated');
  assert.equal(slots.get('acme_widget_3')?.state, 'paused');
  assert.equal(slots.get('_loops/daily')?.kind, 'loop');
  assert.equal(slots.get('_loops/daily')?.state, 'completed');
  assert.equal(slots.get('_pool_3')?.path, path.join(fixture.workspaceRoot, '_pool_3'));

  assert.deepEqual(local.summary.pool, { slots_total: 3, slots_max: 3, slots_in_use: 1, slots_protected: 1, slots_idle: 1 });
  assert.equal(local.retry_queue.length, 1);
  assert.equal(local.retry_queue[0]!.setup_failure, true);
  assert.equal(local.retry_queue[0]!.task_key, 'x/7');

  const loop = local.loops[0]!;
  assert.equal(loop.status, 'completed');
  assert.equal(loop.next_due_at, new Date(FIXTURE_NOW.getTime() - 70 * 60_000 + 86_400_000).toISOString());

  assert.equal(local.epics[0]!.children[0]!.lifecycle, 'running');
  assert.equal(local.summary.counts.running, 1);
  assert.equal(local.summary.counts.needs_info, 1);
  assert.equal(local.summary.counts.failed, 1);
  assert.equal(local.summary.counts.epics_coordinating, 1);
  assert.equal(local.summary.counts.loops, 1);
  assert.equal(local.summary.capacity.remaining, 1);
  const flagKinds = local.summary.flags.map((flag) => flag.kind).sort();
  assert.deepEqual(flagKinds, ['dispatch_deferred', 'protected_workspaces', 'retry_exhausted']);
  assert.equal(local.summary.level, 'bad');
});

test('only running tasks past stale_after_ms are stale', async () => {
  const fixture = await createDashboardFixture();
  const sources = await resolveDashboardSources({ config: fixture.configPath, fresh: true });
  const later = new Date(FIXTURE_NOW.getTime() + 60 * 60_000);
  const quiet = new Date(FIXTURE_NOW.getTime() - 5 * 60_000);
  await fs.utimes(path.join(fixture.sessionDir, 'agent.jsonl'), quiet, quiet);
  const local = await loadRepoLocalState(sources.repos[0]!, { now: later });
  assert.deepEqual(local.tasks.filter((task) => task.stale).map((task) => task.task_key), ['x/1']);
  const activity = Date.parse(local.tasks.find((task) => task.task_key === 'x/1')!.last_activity_at!);
  assert.ok(activity >= quiet.getTime() && activity <= FIXTURE_NOW.getTime(), 'activity is the newest of run state and log mtime');
});

test('ready GitHub labels clear a local needs-info pause and a later start clears a dispatch warning', async () => {
  const fixture = await createDashboardFixture();
  const sources = await resolveDashboardSources({ config: fixture.configPath, fresh: true });
  const workspace = path.join(fixture.workspaceRoot, '_pool_1');
  const { writeRunState } = await import('../runState.js');
  await writeRunState(workspace, fixtureRunState(workspace, {
    issue_number: 8,
    started_at: new Date(FIXTURE_NOW.getTime() - 30_000).toISOString(),
  }));
  const local = await loadRepoLocalState(sources.repos[0]!, {
    now: FIXTURE_NOW,
    github: {
      issues: new Map([[3, {
        number: 3, identifier: 'acme/widget#3', title: 'Answered', labels: ['ready-for-agent'],
        state: 'open', workflow_state: 'ready-for-agent', url: null, updated_at: FIXTURE_NOW.toISOString(),
      }]]),
      pull_requests: [], last_refreshed_at: FIXTURE_NOW.toISOString(), last_error: null,
      backoff_until: null, refreshing: false,
    },
  });
  const task = local.tasks.find(task => task.issue_number === 3);
  assert.equal(task?.lifecycle, 'queued');
  assert.equal(task?.pause_reason, null);
  assert.equal(local.slots.find(slot => slot.issue_number === 3)?.state, 'paused', 'keep the checkout available for resume');
  assert.deepEqual(local.dispatch_deferrals, []);
  assert.ok(!local.summary.flags.some(flag => flag.kind === 'dispatch_deferred'));
});

test('a running task is not stale while its agent log or provider output log is still being written', async () => {
  const fixture = await createDashboardFixture();
  const sources = await resolveDashboardSources({ config: fixture.configPath, fresh: true });
  const later = new Date(FIXTURE_NOW.getTime() + 60 * 60_000);
  const recent = new Date(later.getTime() - 60_000);
  await fs.utimes(path.join(fixture.sessionDir, 'agent.jsonl'), recent, recent);
  let local = await loadRepoLocalState(sources.repos[0]!, { now: later });
  let task = local.tasks.find((entry) => entry.task_key === 'x/1')!;
  assert.equal(task.stale, false, 'agent log activity counts');
  assert.equal(task.last_activity_at, recent.toISOString());

  // A silent agent log but a provider output_log that was just written (the tee target in Claude pipelines).
  const quiet = new Date(FIXTURE_NOW.getTime() - 5 * 60_000);
  await fs.utimes(path.join(fixture.sessionDir, 'agent.jsonl'), quiet, quiet);
  const running = local.runs.find((run) => run.issue_number === 1)!;
  const outputLog = sources.repos[0]!.config!.agents.providers[running.agent_provider!]!.output_log;
  const logPath = path.join(running.workspace_path, outputLog);
  await fs.mkdir(path.dirname(logPath), { recursive: true });
  await fs.writeFile(logPath, '{}\n');
  await fs.utimes(logPath, recent, recent);
  local = await loadRepoLocalState(sources.repos[0]!, { now: later });
  task = local.tasks.find((entry) => entry.task_key === 'x/1')!;
  assert.equal(task.stale, false, 'provider output_log activity counts');
});

test('a running task whose worker process is gone is stale regardless of recent activity', async () => {
  const fixture = await createDashboardFixture();
  const sources = await resolveDashboardSources({ config: fixture.configPath, fresh: true });
  const run = sources.repos[0]!.workspace_root!;
  const runPath = path.join(run, '_pool_1', '.symphony', 'run.json');
  const state = JSON.parse(await fs.readFile(runPath, 'utf8')) as Record<string, unknown>;
  assert.equal(state.status, 'agent-running');
  // PID 2^22-1 is above the macOS/Linux default pid ceiling, so it cannot be a live process.
  await fs.writeFile(runPath, JSON.stringify({ ...state, worker_pid: 4194303 }), 'utf8');
  const local = await loadRepoLocalState(sources.repos[0]!, { now: FIXTURE_NOW });
  const task = local.tasks.find((entry) => entry.task_key === 'x/1')!;
  assert.equal(task.worker_alive, false);
  assert.equal(task.stale, true);
});

test('an issue with an old cancelled folder and a live one shows the live run, whichever is read first', async () => {
  for (const oldSlot of ['_pool_0', '_pool_9']) {
    const fixture = await createDashboardFixture();
    const sources = await resolveDashboardSources({ config: fixture.configPath, fresh: true });
    const { writeRunState } = await import('../runState.js');
    const old = path.join(fixture.workspaceRoot, oldSlot);
    await writeRunState(old, fixtureRunState(old, {
      status: 'cancelled',
      updated_at: new Date(FIXTURE_NOW.getTime() - 3 * 60 * 60_000).toISOString(),
      started_at: new Date(FIXTURE_NOW.getTime() - 20 * 60 * 60_000).toISOString(),
    }));
    // GitHub still says agent-running, which makes both folders count as running.
    const local = await loadRepoLocalState(sources.repos[0]!, {
      now: FIXTURE_NOW,
      github: {
        issues: new Map([[1, {
          number: 1, identifier: 'acme/widget#1', title: 'Live', labels: ['agent-running'],
          state: 'open', workflow_state: 'agent-running', url: null, updated_at: FIXTURE_NOW.toISOString(),
        }]]),
        pull_requests: [], last_refreshed_at: FIXTURE_NOW.toISOString(), last_error: null,
        backoff_until: null, refreshing: false,
      },
    });
    const task = local.tasks.find((entry) => entry.task_key === 'x/1')!;
    assert.equal(task.workspace_path, path.join(fixture.workspaceRoot, '_pool_1'), `old folder ${oldSlot}`);
    assert.equal(task.stale, false, `old folder ${oldSlot}`);
  }
});

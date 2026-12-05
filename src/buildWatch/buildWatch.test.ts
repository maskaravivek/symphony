import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { RaiseAttentionInput } from '../attention/attention.js';
import { loadWorkflowFromFile } from '../workflow/loadWorkflow.js';
import {
  BUILD_WATCH_DEFAULTS, buildWatchDue, defaultPriorityLabel, issueKey, readBuildWatchState, runBuildWatch, writeBuildWatchState,
  type BuildWatchGithub, type BuildWatchState, type CommitCheck, type FailedJob, type WatchIssue, type WorkflowRun, type WorkflowSummary,
} from './buildWatch.js';

const NOW = new Date('2026-12-05T12:00:00Z');

class FakeGithub implements BuildWatchGithub {
  readonly repository = 'acme/app';
  checks: CommitCheck[] = [];
  workflows: WorkflowSummary[] = [];
  runs = new Map<number, WorkflowRun[]>();
  tags: string[] = [];
  jobs = new Map<number, FailedJob[]>();
  issues: (WatchIssue & { labels: string[]; open: boolean; comments: string[] })[] = [];
  reruns: number[] = [];
  labelsEnsured: string[] = [];

  async defaultBranch() { return 'main'; }
  async branchHead() { return { sha: 'abc1234567890', date: null }; }
  async listCommitChecks() { return this.checks; }
  async listWorkflows() { return this.workflows; }
  async listWorkflowRuns(id: number) { return this.runs.get(id) ?? []; }
  async listTagNames() { return this.tags; }
  async rerunFailedJobs(id: number) { this.reruns.push(id); }
  async failedJobs(id: number) { return this.jobs.get(id) ?? []; }
  async listOpenIssuesWithLabel(label: string) { return this.issues.filter((issue) => issue.open && issue.labels.includes(label)); }
  async createIssue(title: string, body: string, labels: string[]) {
    const number = 100 + this.issues.length;
    this.issues.push({ number, title, body, url: `https://github.com/acme/app/issues/${number}`, labels, open: true, comments: [] });
    return { number, url: `https://github.com/acme/app/issues/${number}` };
  }
  async commentOnIssue(number: number, body: string) { this.issue(number).comments.push(body); }
  async closeIssue(number: number) { this.issue(number).open = false; }
  async ensureLabels(labels: string[]) { this.labelsEnsured.push(...labels); }
  issue(number: number) { return this.issues.find((issue) => issue.number === number)!; }
}

const run = (over: Partial<WorkflowRun>): WorkflowRun => ({
  id: 1, workflow_id: 1, name: 'CI', event: 'push', head_branch: 'main', head_sha: 'abc1234567890', status: 'completed',
  conclusion: 'success', run_attempt: 1, url: 'https://github.com/acme/app/actions/runs/1', created_at: '2026-12-05T10:00:00Z', ...over,
});
const check = (over: Partial<CommitCheck>): CommitCheck => ({
  name: 'Cloudflare Pages', app: 'cloudflare-workers-and-pages', status: 'completed', conclusion: 'success',
  url: 'https://dash.cloudflare.com/x', detail: null, completed_at: '2026-12-05T10:00:00Z', ...over,
});
const emptyState = (): BuildWatchState => ({ next_check_at: null, last_check_at: null, reported: {} });

function watch(github: FakeGithub, state: BuildWatchState, attention: { raised: RaiseAttentionInput[]; resolved: string[] } = { raised: [], resolved: [] }, now = NOW) {
  return runBuildWatch({
    github, state, now, repoId: 'app', config: { ...BUILD_WATCH_DEFAULTS, enabled: true, ignore: ['Optional Lint'] },
    queueLabels: ['ready-for-agent'], priorityLabel: 'priority:p1',
    raiseAttention: async (input) => { attention.raised.push(input); },
    resolveAttention: async (key) => { attention.resolved.push(key); },
  });
}

test('a failing Cloudflare build becomes one ready-for-agent issue; Actions check runs and ignored checks are skipped', async () => {
  const github = new FakeGithub();
  github.checks = [
    check({ conclusion: 'failure', detail: 'Build failed: npm run build exited 1', completed_at: '2026-12-05T10:00:00Z' }),
    check({ conclusion: 'success', completed_at: '2026-12-04T10:00:00Z' }),
    check({ name: 'build (ubuntu)', app: 'github-actions', conclusion: 'failure' }),
    check({ name: 'Optional Lint', app: 'other', conclusion: 'failure' }),
    check({ name: 'railway - api', app: null, conclusion: 'error' }),
  ];
  const state = emptyState();
  const result = await watch(github, state);
  assert.deepEqual(result.failures.map((failure) => failure.key).sort(), ['check:Cloudflare Pages', 'check:railway - api']);
  assert.equal(github.issues.length, 2);
  const [cloudflare] = github.issues;
  assert.equal(cloudflare!.title, 'CI: Cloudflare Pages is failing on main');
  assert.deepEqual(cloudflare!.labels, ['ci-failure', 'ready-for-agent', 'priority:p1']);
  assert.equal(issueKey(cloudflare!.body), 'check:Cloudflare Pages');
  assert.match(cloudflare!.body, /Build failed: npm run build exited 1/);
  assert.match(cloudflare!.body, /wrangler/);
  assert.equal(result.next_check_at, '2026-12-06T12:00:00.000Z', 'nothing pending: next look is a day later');

  const again = await watch(github, state, undefined, new Date('2026-12-06T12:00:00Z'));
  assert.equal(github.issues.length, 2, 'the same failure never opens a second issue');
  assert.deepEqual(again.commented, [], 'nor comments again while it is the same commit');
});

test('a failed workflow run is rerun once before an issue is filed; release runs on tags count, PR and branch runs do not', async () => {
  const github = new FakeGithub();
  github.workflows = [
    { id: 1, name: 'CI', path: '.github/workflows/ci.yml', state: 'active' },
    { id: 2, name: 'Play Release', path: '.github/workflows/release.yml', state: 'active' },
    { id: 3, name: 'Old', path: '.github/workflows/old.yml', state: 'disabled_manually' },
    { id: 4, name: 'Copilot', path: 'dynamic/copilot', state: 'active' },
  ];
  github.tags = ['v2.0.0'];
  github.runs.set(1, [
    run({ id: 50, event: 'pull_request', conclusion: 'failure' }),
    run({ id: 49, head_branch: 'feature/x', conclusion: 'failure' }),
    run({ id: 48, conclusion: 'failure' }),
  ]);
  github.runs.set(2, [run({ id: 70, workflow_id: 2, name: 'Play Release', head_branch: 'v2.0.0', conclusion: 'failure', run_attempt: 2, url: 'https://github.com/acme/app/actions/runs/70' })]);
  github.runs.set(3, [run({ id: 90, conclusion: 'failure' })]);
  github.jobs.set(70, [{ name: 'upload', steps: ['Upload to Play'], annotations: ['Error: The caller does not have permission'] }]);
  const state = emptyState();

  const first = await watch(github, state);
  assert.deepEqual(github.reruns, [48], 'first failure on main is retried, not reported');
  assert.equal(first.reruns, 1);
  assert.equal(first.next_check_at, '2026-12-05T12:30:00.000Z', 'look again soon to see how the rerun went');
  assert.deepEqual(github.issues.map((issue) => issue.title), ['CI: Play Release is failing (v2.0.0)']);
  assert.match(github.issues[0]!.body, /Failed job: upload › Upload to Play\n  Error: The caller does not have permission/);
  assert.match(github.issues[0]!.body, /gh run view 70 -R acme\/app --log-failed/);
  assert.match(github.issues[0]!.body, /still failing after a rerun, attempt 2/);

  github.runs.set(1, [run({ id: 48, conclusion: 'failure', run_attempt: 2 })]);
  await watch(github, state, undefined, new Date('2026-12-05T12:30:00Z'));
  assert.deepEqual(github.reruns, [48], 'never reruns twice');
  assert.equal(github.issues.length, 2);
  assert.equal(github.issues[1]!.title, 'CI: CI is failing on main');

  github.runs.set(1, [run({ id: 51, conclusion: 'failure', run_attempt: 2 })]);
  const later = await watch(github, state, undefined, new Date('2026-12-06T12:30:00Z'));
  assert.deepEqual(later.commented, [github.issues[1]!.number], 'a new failing run is noted on the open issue');
  assert.match(github.issues[1]!.comments[0]!, /Still failing on main \(failure\)/);
});

test('release, publish and deploy runs, and runs someone started by hand, are never rerun automatically', async () => {
  const github = new FakeGithub();
  github.workflows = [
    { id: 1, name: 'Publish NPM Packages', path: '.github/workflows/npm.yml', state: 'active' },
    { id: 2, name: 'Build VS Code Extension', path: '.github/workflows/build-vscode-extension.yml', state: 'active' },
    { id: 3, name: 'Nightly tests', path: '.github/workflows/nightly.yml', state: 'active' },
  ];
  github.runs.set(1, [run({ id: 11, event: 'schedule', conclusion: 'failure' })]);
  github.runs.set(2, [run({ id: 12, event: 'workflow_dispatch', conclusion: 'failure' })]);
  github.runs.set(3, [run({ id: 13, event: 'schedule', conclusion: 'timed_out' })]);
  await watch(github, emptyState());
  assert.deepEqual(github.reruns, [13]);
  assert.deepEqual(github.issues.map((issue) => issue.title).sort(), ['CI: Build VS Code Extension is failing on main', 'CI: Publish NPM Packages is failing on main']);
});

test('a passing check closes its issue and resolves attention; account problems go to the user instead of an issue', async () => {
  const github = new FakeGithub();
  github.workflows = [{ id: 1, name: 'macOS CI', path: '.github/workflows/macos.yml', state: 'active' }];
  github.runs.set(1, [run({ id: 5, conclusion: 'failure', run_attempt: 1, created_at: '2026-10-01T00:00:00Z' })]);
  github.jobs.set(5, [{ name: 'build', steps: [], annotations: ['The job was not started because your account is locked due to a billing issue.'] }]);
  github.checks = [check({ conclusion: 'failure' })];
  const attention = { raised: [] as RaiseAttentionInput[], resolved: [] as string[] };
  const state = emptyState();

  await watch(github, state, attention);
  assert.deepEqual(github.reruns, [], 'runs older than the rerun window are reported as they are');
  assert.equal(attention.raised.length, 1);
  assert.equal(attention.raised[0]!.key, 'failure:build:app:workflow:.github/workflows/macos.yml');
  assert.match(attention.raised[0]!.action, /account is locked due to a billing issue/);
  assert.deepEqual(github.issues.map((issue) => issue.title), ['CI: Cloudflare Pages is failing on main']);

  github.checks = [check({ conclusion: 'success' })];
  github.runs.set(1, [run({ id: 6, conclusion: 'success' })]);
  const fixed = await watch(github, state, attention, new Date('2026-12-06T12:00:00Z'));
  assert.deepEqual(fixed.closed, [100]);
  assert.equal(github.issue(100).open, false);
  assert.match(github.issue(100).comments.at(-1)!, /now passes on main/);
  assert.deepEqual(attention.resolved.sort(), ['failure:build:app:check:Cloudflare Pages', 'failure:build:app:workflow:.github/workflows/macos.yml']);
  assert.deepEqual(state.reported, {});
});

test('scheduling, priority labels, state files and config', async (t) => {
  assert.equal(buildWatchDue({ ...BUILD_WATCH_DEFAULTS }, emptyState()), false, 'off unless enabled');
  assert.equal(buildWatchDue({ ...BUILD_WATCH_DEFAULTS, enabled: true }, emptyState()), true);
  assert.equal(buildWatchDue({ ...BUILD_WATCH_DEFAULTS, enabled: true }, { ...emptyState(), next_check_at: '2026-12-06T00:00:00Z' }, NOW), false);
  assert.equal(defaultPriorityLabel({ 'priority:p0': 1, 'priority:p1': 2, 'priority:p2': 3 }), 'priority:p1');
  assert.equal(defaultPriorityLabel({ 'priority: urgent': 1, 'priority: high': 2 }), 'priority: high');
  assert.equal(defaultPriorityLabel(null), null);

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'symphony-build-watch-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, '.symphony', 'build-watch.json');
  assert.deepEqual(await readBuildWatchState(file), emptyState());
  await writeBuildWatchState(file, { next_check_at: 'x', last_check_at: 'y', reported: { a: 'b' } });
  assert.deepEqual(await readBuildWatchState(file), { next_check_at: 'x', last_check_at: 'y', reported: { a: 'b' } });

  const workflow = path.join(dir, 'WORKFLOW.md');
  await fs.writeFile(workflow, `---\ntracker:\n  kind: github\n  owner: acme\n  repo: app\nagents:\n  default: codex\n  providers:\n    codex:\n      command: codex exec -\nbuild_watch:\n  ignore: [Optional Lint]\n---\nDo the work.\n`);
  const loaded = await loadWorkflowFromFile(workflow, { GITHUB_TOKEN: 'x' });
  assert.deepEqual(loaded.config.build_watch, { enabled: true, interval_ms: 86_400_000, branch: null, priority_label: null, ignore: ['Optional Lint'] });
  await fs.writeFile(workflow, `---\ntracker:\n  kind: github\n  owner: acme\n  repo: app\nagents:\n  default: codex\n  providers:\n    codex:\n      command: codex exec -\n---\nDo the work.\n`);
  assert.equal((await loadWorkflowFromFile(workflow, { GITHUB_TOKEN: 'x' })).config.build_watch, undefined, 'unset, so the server default applies');
});

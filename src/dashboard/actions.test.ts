import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { attentionDirFor, raiseAttention, readAttention } from '../attention/attention.js';
import { handledItemsFileFor, readHandledItems } from '../status/dashboard/handledItems.js';
import type { ActionResult, ChangeEvent } from '../status/dashboardTypes.js';
import type { RunState } from '../status/runState.js';
import type { BridgeTask } from '../telegram/bridge.js';
import type { DashboardActionBackend } from './actions.js';
import { createDashboardRequestHandler, MAX_ACTION_BODY_BYTES, type DashboardServerOptions } from './server.js';

function runState(overrides: Partial<RunState>): RunState {
  const workspacePath = '/tmp/symphony-actions-test/issue-42';
  return {
    repo_id: null,
    owner: 'mangoappstudio',
    repo: 'mdedit',
    issue_id: 'issue-42',
    issue_number: 42,
    issue_identifier: 'mangoappstudio/mdedit#42',
    issue_url: 'https://github.test/mangoappstudio/mdedit/issues/42',
    issue_title: 'Dashboard test issue',
    issue_state: 'open',
    labels: ['needs-info'],
    workflow_state: 'needs-info',
    workspace_path: workspacePath,
    workspace_strategy: 'durable_issue_workspace',
    attempt: 1,
    session_id: 'session-1',
    agent_provider: 'codex',
    agent_provider_group: 'codex',
    agent_provider_kind: 'codex',
    agent_thread_id: 'thread-1',
    agent_mode: 'autonomous',
    agent_log_path: path.join(workspacePath, '.symphony', 'codex.jsonl'),
    codex_thread_id: 'thread-1',
    codex_mode: 'autonomous',
    pause_reason: 'needs-info',
    worker_pid: null,
    status: 'paused',
    started_at: '2026-07-08T11:00:00.000Z',
    finished_at: '2026-07-08T11:30:00.000Z',
    last_exit_code: 0,
    last_signal: null,
    last_error: null,
    prompt_path: path.join(workspacePath, '.symphony', 'prompt.md'),
    agent_output_path: path.join(workspacePath, '.symphony', 'codex.jsonl'),
    codex_jsonl_path: path.join(workspacePath, '.symphony', 'codex.jsonl'),
    last_message_path: null,
    last_seen_comment_id: null,
    status_comment_id: null,
    last_handoff_at: null,
    updated_at: '2026-07-08T12:00:00.000Z',
    ...overrides,
  } as RunState;
}

function task(key: string, overrides: Partial<RunState> = {}): BridgeTask {
  return { key, state: runState(overrides), lastMessage: 'Which database should I use?' };
}

interface FakeBackend extends DashboardActionBackend {
  comments: Array<{ key: string; marker: string; text: string }>;
  resumes: Array<{ key: string; options: { approvePlan?: boolean; handoff?: boolean } | undefined }>;
  list: BridgeTask[];
  resumeResult: boolean;
  closed: string[];
  queued: string[];
  issueOpen: boolean;
  awaiting: boolean | undefined;
  failWith?: Error;
}

function fakeBackend(list: BridgeTask[]): FakeBackend {
  const backend: FakeBackend = {
    comments: [],
    resumes: [],
    list,
    resumeResult: true,
    closed: [],
    queued: [],
    issueOpen: true,
    awaiting: undefined,
    async closeIssue(repoId, number) {
      if (backend.issueOpen) backend.closed.push(`${repoId}#${number}`);
      return backend.issueOpen;
    },
    async queueIssue(repoId, number) {
      if (backend.issueOpen) backend.queued.push(`${repoId}#${number}`);
      return backend.issueOpen;
    },
    async tasks() {
      if (backend.failWith) throw backend.failWith;
      return backend.list;
    },
    async comment(entry, marker, text) {
      backend.comments.push({ key: entry.key, marker, text });
      return backend.comments.length;
    },
    async resume(entry, options) {
      backend.resumes.push({ key: entry.key, options });
      return backend.resumeResult;
    },
    async awaitingHuman() {
      return backend.awaiting ?? true;
    },
  };
  return backend;
}

interface Harness {
  root: string;
  workflowPath: string;
  backend: FakeBackend;
  factoryCalls: () => number;
  events: ChangeEvent[];
  port: number;
  flush(): Promise<number>;
  close(): Promise<void>;
}

async function writeWorkflow(root: string): Promise<string> {
  const workspaceRoot = path.join(root, 'workspaces');
  await fs.mkdir(workspaceRoot, { recursive: true });
  const workflowPath = path.join(root, 'WORKFLOW.md');
  await fs.writeFile(workflowPath, `---
tracker:
  owner: mangoappstudio
  repo: mdedit
  token: test
  terminal_states: [closed]
  required_labels: [ready-for-agent]
  ignored_labels: [blocked, ready-for-human, wontfix]
workspace:
  root: ${workspaceRoot}
agents:
  default: codex
  providers:
    codex:
      command: 'true'
---
Prompt
`, 'utf8');
  return workflowPath;
}

async function harness(list: BridgeTask[], extra: Partial<DashboardServerOptions> = {}): Promise<Harness> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'symphony-dashboard-actions-'));
  const workflowPath = await writeWorkflow(root);
  const backend = fakeBackend(list);
  let calls = 0;
  const handler = createDashboardRequestHandler({
    workflow: workflowPath,
    refreshMs: 1000,
    liveRefresh: false,
    uiDir: root,
    actionBackend: async () => {
      calls += 1;
      return backend;
    },
    ...extra,
  });
  const events: ChangeEvent[] = [];
  const emit = handler.stream.emit.bind(handler.stream);
  handler.stream.emit = (event: ChangeEvent) => {
    events.push(event);
    emit(event);
  };
  const server = http.createServer((req, res) => void handler(req, res));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    root,
    workflowPath,
    backend,
    factoryCalls: () => calls,
    events,
    port,
    flush: () => handler.flushPending(),
    close: async () => {
      handler.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

interface RawResponse { status: number; headers: http.IncomingHttpHeaders; body: string; json: () => Record<string, unknown> }

function request(port: number, method: string, requestPath: string, body?: string | Buffer, headers: Record<string, string> = {}): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: requestPath, method, headers }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => (text += chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: text, json: () => JSON.parse(text) as Record<string, unknown> }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

const ACTION_HEADERS = { 'Content-Type': 'application/json', 'X-Symphony-Action': '1' };

function post(port: number, route: string, value: unknown, headers: Record<string, string> = ACTION_HEADERS): Promise<RawResponse> {
  return request(port, 'POST', route, JSON.stringify(value), headers);
}

const MARKER = /^<!-- symphony-dashboard:[0-9a-f-]{36} -->$/;

test('reply posts the answer with a fresh marker, resumes, and nudges the change stream', async () => {
  const h = await harness([task('default#42')]);
  try {
    const response = await post(h.port, '/api/actions/task', { task_key: 'default/42', action: 'reply', text: '  Use Postgres.  ' });
    assert.equal(response.status, 200);
    const result = response.json() as unknown as ActionResult;
    assert.deepEqual({ ok: result.ok, resumed: result.resumed }, { ok: true, resumed: true });
    assert.match(result.message, /mangoappstudio\/mdedit#42/);
    assert.match(result.message, /resume/);
    assert.equal(h.backend.comments.length, 1);
    assert.match(h.backend.comments[0]!.marker, MARKER);
    assert.equal(h.backend.comments[0]!.text, 'User instruction received through the Symphony dashboard:\n\nUse Postgres.');
    assert.deepEqual(h.backend.resumes, [{ key: 'default#42', options: { handoff: false, approvePlan: false } }]);
    assert.deepEqual(h.events.map((event) => [event.scope, event.repo_id]), [['local', 'default']]);

    // A second answer gets a different marker; the backend is created once and reused.
    await post(h.port, '/api/actions/task', { task_key: 'default/42', action: 'reply', text: 'Also add an index.' });
    assert.equal(h.backend.comments.length, 2);
    assert.notEqual(h.backend.comments[0]!.marker, h.backend.comments[1]!.marker);
    assert.equal(h.factoryCalls(), 1);
  } finally {
    await h.close();
  }
});

test('approve_plan resumes with approvePlan and handoff; "implement" as a reply does the same', async () => {
  const planning = { status: 'completed' as const, workflow_state: 'ready-for-human', agent_mode: 'planning' as const, pause_reason: null };
  const h = await harness([task('default#42', planning), task('default#7', { issue_number: 7, issue_identifier: 'mangoappstudio/mdedit#7' })]);
  try {
    const approved = await post(h.port, '/api/actions/task', { task_key: 'default/42', action: 'approve_plan' });
    assert.equal(approved.status, 200);
    assert.equal((approved.json() as unknown as ActionResult).resumed, true);
    assert.match((approved.json() as unknown as ActionResult).message, /Plan approved/);
    assert.equal(h.backend.comments.length, 0, 'no text, nothing posted');
    assert.deepEqual(h.backend.resumes.at(-1), { key: 'default#42', options: { handoff: true, approvePlan: true } });

    const withText = await post(h.port, '/api/actions/task', { task_key: 'default/42', action: 'approve_plan', text: 'Ship it, keep the old API.' });
    assert.equal(withText.status, 200);
    assert.equal(h.backend.comments.length, 1);
    assert.match(h.backend.comments[0]!.text, /Ship it, keep the old API\.$/);

    await post(h.port, '/api/actions/task', { task_key: 'default/42', action: 'reply', text: 'Implement' });
    assert.deepEqual(h.backend.resumes.at(-1), { key: 'default#42', options: { handoff: true, approvePlan: true } });
    await post(h.port, '/api/actions/task', { task_key: 'default/42', action: 'reply', text: 'Please split step 2.' });
    assert.deepEqual(h.backend.resumes.at(-1), { key: 'default#42', options: { handoff: true, approvePlan: false } });

    const notPlanning = await post(h.port, '/api/actions/task', { task_key: 'default/7', action: 'approve_plan' });
    assert.equal(notPlanning.status, 409);
    assert.match(notPlanning.json().error as string, /not waiting for plan approval/);

    h.backend.awaiting = false;
    const stale = await post(h.port, '/api/actions/task', { task_key: 'default/42', action: 'reply', text: 'late' });
    assert.equal(stale.status, 409);
    assert.match(stale.json().error as string, /no longer waiting/);
  } finally {
    await h.close();
  }
});

test('retry posts an optional hint and resumes', async () => {
  const h = await harness([task('default#42', { status: 'failed', pause_reason: null })]);
  try {
    const plain = await post(h.port, '/api/actions/task', { task_key: 'default/42', action: 'retry' });
    assert.equal(plain.status, 200);
    assert.match((plain.json() as unknown as ActionResult).message, /queued to run again/);
    assert.equal(h.backend.comments.length, 0);

    const hinted = await post(h.port, '/api/actions/task', { task_key: 'default/42', action: 'retry', text: 'The flaky test is known; skip it.' });
    assert.equal(hinted.status, 200);
    assert.equal(h.backend.comments.length, 1);
    assert.equal(h.backend.comments[0]!.text, 'Retry hint received through the Symphony dashboard:\n\nThe flaky test is known; skip it.');
    assert.equal(h.backend.resumes.length, 2);
  } finally {
    await h.close();
  }
});

test('loop task keys map to bridge loop keys', async () => {
  const h = await harness([task('default#loop:nightly', { loop_id: 'nightly', issue_number: null })]);
  try {
    const response = await post(h.port, '/api/actions/task', { task_key: 'default/loop/nightly', action: 'reply', text: 'Use staging.' });
    assert.equal(response.status, 200);
    assert.match((response.json() as unknown as ActionResult).message, /saved locally for loop nightly/);
    assert.equal(h.backend.comments[0]!.key, 'default#loop:nightly');
    assert.deepEqual(h.backend.resumes, [{ key: 'default#loop:nightly', options: { handoff: false, approvePlan: false } }]);
  } finally {
    await h.close();
  }
});

test('resume returning false is reported as saved but not requeued', async () => {
  const h = await harness([task('default#42'), task('default#loop:nightly', { loop_id: 'nightly', issue_number: null })]);
  h.backend.resumeResult = false;
  try {
    const response = await post(h.port, '/api/actions/task', { task_key: 'default/42', action: 'reply', text: 'Use Postgres.' });
    assert.equal(response.status, 200);
    const result = response.json() as unknown as ActionResult;
    assert.equal(result.resumed, false);
    assert.match(result.message, /^Answer posted on GitHub for .*, but it could not be requeued/);

    const loop = await post(h.port, '/api/actions/task', { task_key: 'default/loop/nightly', action: 'retry' });
    const loopResult = loop.json() as unknown as ActionResult;
    assert.equal(loopResult.resumed, false);
    assert.match(loopResult.message, /^Nothing was changed for loop nightly: this scheduled loop could not resume/);
  } finally {
    await h.close();
  }
});

test('a reply to a running task is saved, queued, and requeued once the run has ended', async () => {
  const running = task('default#42', { status: 'agent-running', pause_reason: null });
  const h = await harness([running]);
  try {
    const response = await post(h.port, '/api/actions/task', { task_key: 'default/42', action: 'reply', text: 'use sqlite' });
    assert.equal(response.status, 200);
    const result = response.json();
    assert.equal(result.resumed, false);
    assert.equal(result.queued, true);
    assert.match(result.message as string, /^Saved on GitHub for .*mid-run.*queued again when this run finishes\.$/);
    assert.equal(h.backend.comments.length, 1);
    assert.match(h.backend.comments[0]!.text, /use sqlite$/);
    assert.equal(h.backend.resumes.length, 0);

    // Still running: nothing happens and the reply keeps waiting.
    assert.equal(await h.flush(), 1);
    assert.equal(h.backend.resumes.length, 0);

    // The run ended without having seen the comment: requeue once, then forget it.
    h.backend.list = [task('default#42', { status: 'completed', pause_reason: null, last_seen_comment_id: null })];
    assert.equal(await h.flush(), 0);
    assert.deepEqual(h.backend.resumes.map((entry) => entry.key), ['default#42']);
    assert.equal(await h.flush(), 0);
    assert.equal(h.backend.resumes.length, 1);
  } finally {
    await h.close();
  }
});

test('a queued reply is not requeued when a later run already saw the comment, or the task is gone', async () => {
  const h = await harness([task('default#42', { status: 'retry-wait', pause_reason: null }), task('default#43', { status: 'agent-running', pause_reason: null })]);
  try {
    await post(h.port, '/api/actions/task', { task_key: 'default/42', action: 'retry', text: 'try the other branch' });
    await post(h.port, '/api/actions/task', { task_key: 'default/43', action: 'reply', text: 'note' });
    assert.equal(h.backend.comments.length, 2);
    h.backend.list = [task('default#42', { status: 'completed', pause_reason: null, last_seen_comment_id: 5 })];
    assert.equal(await h.flush(), 0);
    assert.equal(h.backend.resumes.length, 0);
  } finally {
    await h.close();
  }
});

test('a running task with nothing to save, or a plan approval, is refused with 409', async () => {
  const h = await harness([task('default#42', { status: 'agent-running', pause_reason: null })]);
  try {
    const retry = await post(h.port, '/api/actions/task', { task_key: 'default/42', action: 'retry' });
    assert.equal(retry.status, 409);
    assert.match(retry.json().error as string, /agent is running/);
    const approve = await post(h.port, '/api/actions/task', { task_key: 'default/42', action: 'approve_plan', text: 'ok' });
    assert.equal(approve.status, 409);
    assert.equal(h.backend.comments.length, 0);
    assert.equal(h.backend.resumes.length, 0);
    assert.equal(h.events.length, 0);
  } finally {
    await h.close();
  }
});

test('validation: unknown tasks, missing or long text, bad JSON and bad fields', async () => {
  const h = await harness([task('default#42')]);
  try {
    assert.equal((await post(h.port, '/api/actions/task', { task_key: 'default/99', action: 'reply', text: 'x' })).status, 404);
    assert.equal((await post(h.port, '/api/actions/task', { task_key: 'other/42', action: 'reply', text: 'x' })).status, 404);
    assert.equal((await post(h.port, '/api/actions/task', { task_key: 'nonsense', action: 'reply', text: 'x' })).status, 404);

    const missing = await post(h.port, '/api/actions/task', { task_key: 'default/42', action: 'reply' });
    assert.equal(missing.status, 400);
    assert.match(missing.json().error as string, /text is required/);
    assert.equal((await post(h.port, '/api/actions/task', { task_key: 'default/42', action: 'reply', text: '   ' })).status, 400);
    assert.equal((await post(h.port, '/api/actions/task', { task_key: 'default/42', action: 'reply', text: 'x'.repeat(8001) })).status, 400);
    assert.equal((await post(h.port, '/api/actions/task', { task_key: 'default/42', action: 'reply', text: 'x'.repeat(8000) })).status, 200);
    assert.equal((await post(h.port, '/api/actions/task', { task_key: 'default/42', action: 'reply', text: 5 })).status, 400);
    assert.equal((await post(h.port, '/api/actions/task', { task_key: 'default/42', action: 'delete' })).status, 400);
    assert.equal((await post(h.port, '/api/actions/task', ['default/42'])).status, 400);
    const badJson = await request(h.port, 'POST', '/api/actions/task', '{"task_key":', ACTION_HEADERS);
    assert.equal(badJson.status, 400);
    assert.match(badJson.json().error as string, /valid JSON/);
    assert.equal(h.backend.comments.length, 1, 'only the valid 8000-char reply was posted');
  } finally {
    await h.close();
  }
});

test('CSRF guard: content type, custom header and Origin', async () => {
  const h = await harness([task('default#42')], { allowedOrigins: ['https://dash.example.com'] });
  const body = { task_key: 'default/42', action: 'reply', text: 'hi' };
  try {
    const noHeader = await post(h.port, '/api/actions/task', body, { 'Content-Type': 'application/json' });
    assert.equal(noHeader.status, 403);
    assert.match(noHeader.json().error as string, /X-Symphony-Action/);
    assert.equal((await post(h.port, '/api/actions/task', body, { 'Content-Type': 'application/json', 'X-Symphony-Action': '0' })).status, 403);
    assert.equal((await post(h.port, '/api/actions/task', body, { 'Content-Type': 'text/plain', 'X-Symphony-Action': '1' })).status, 403);
    assert.equal((await post(h.port, '/api/actions/task', body, { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Symphony-Action': '1' })).status, 403);

    const crossOrigin = await post(h.port, '/api/actions/task', body, { ...ACTION_HEADERS, Origin: 'https://evil.example' });
    assert.equal(crossOrigin.status, 403);
    assert.match(crossOrigin.json().error as string, /cross-origin/);
    assert.equal((await post(h.port, '/api/actions/task', body, { ...ACTION_HEADERS, Origin: 'null' })).status, 403);
    assert.equal((await post(h.port, '/api/actions/task', body, { ...ACTION_HEADERS, Origin: `http://localhost:${h.port}` })).status, 403, 'Origin must match Host exactly');
    assert.equal(h.backend.comments.length, 0);
    assert.equal(h.factoryCalls(), 0, 'rejected requests never create the backend');

    assert.equal((await post(h.port, '/api/actions/task', body, { ...ACTION_HEADERS, Origin: `http://127.0.0.1:${h.port}` })).status, 200);
    assert.equal((await post(h.port, '/api/actions/task', body, { ...ACTION_HEADERS, 'Content-Type': 'application/json; charset=utf-8', Origin: 'https://dash.example.com' })).status, 200);
    assert.equal(h.backend.comments.length, 2);
  } finally {
    await h.close();
  }
});

test('oversized bodies get 413', async () => {
  const h = await harness([task('default#42')]);
  try {
    const big = JSON.stringify({ task_key: 'default/42', action: 'reply', text: 'x'.repeat(MAX_ACTION_BODY_BYTES) });
    const response = await request(h.port, 'POST', '/api/actions/task', big, ACTION_HEADERS);
    assert.equal(response.status, 413);
    // Same limit without a declared length (chunked upload).
    const chunked = await request(h.port, 'POST', '/api/actions/task', big, { ...ACTION_HEADERS, 'Transfer-Encoding': 'chunked' });
    assert.equal(chunked.status, 413);
    assert.equal(h.backend.comments.length, 0);
  } finally {
    await h.close();
  }
});

test('backend errors return a generic 500 without the provider message', async () => {
  const h = await harness([task('default#42')]);
  h.backend.failWith = new Error('Bad credentials for token ghp_secret123');
  const errors: unknown[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => void errors.push(args);
  try {
    const response = await post(h.port, '/api/actions/task', { task_key: 'default/42', action: 'reply', text: 'hi' });
    assert.equal(response.status, 500);
    assert.doesNotMatch(response.body, /ghp_secret123|Bad credentials/);
    assert.doesNotMatch(JSON.stringify(errors), /ghp_secret123/);
  } finally {
    console.error = original;
    await h.close();
  }
});

test('attention resolve and retry', async () => {
  const h = await harness([task('default#42', { status: 'failed', pause_reason: null })]);
  const dir = attentionDirFor(h.workflowPath);
  try {
    const plain = await raiseAttention(dir, { kind: 'connection', summary: 'PostHog is not connected', action: 'Connect it', source: { type: 'system' } });
    const resolved = await post(h.port, '/api/actions/attention', { id: plain.id, action: 'resolve' });
    assert.equal(resolved.status, 200);
    assert.deepEqual(resolved.json(), { ok: true, resumed: false, message: 'Reminder dismissed. Nothing was changed on GitHub.' });
    const after = await readAttention(dir, plain.id);
    assert.equal(after?.status, 'resolved');
    assert.equal(after?.resolution, 'closed by the user on the dashboard');
    assert.match((await post(h.port, '/api/actions/attention', { id: plain.id, action: 'resolve' })).json().message as string, /already dismissed/);

    const noTask = await post(h.port, '/api/actions/attention', { id: (await raiseAttention(dir, { kind: 'other', summary: 'Renew the domain', action: 'Renew', source: { type: 'system' } })).id, action: 'retry' });
    assert.equal(noTask.status, 409);

    const failure = await raiseAttention(dir, { kind: 'failure', summary: 'Build broke', action: 'Retry', source: { type: 'task', repo_id: 'default', ref: '42', task_key: 'default#42' } });
    h.backend.resumeResult = false;
    const notRestarted = await post(h.port, '/api/actions/attention', { id: failure.id, action: 'retry' });
    assert.equal(notRestarted.status, 200);
    assert.equal((notRestarted.json() as unknown as ActionResult).resumed, false);
    assert.equal((await readAttention(dir, failure.id))?.status, 'open');

    h.backend.resumeResult = true;
    const retried = await post(h.port, '/api/actions/attention', { id: failure.id, action: 'retry' });
    assert.equal(retried.status, 200);
    assert.equal((retried.json() as unknown as ActionResult).resumed, true);
    assert.deepEqual(h.backend.resumes.at(-1), { key: 'default#42', options: undefined });
    const closed = await readAttention(dir, failure.id);
    assert.equal(closed?.status, 'resolved');
    assert.equal(closed?.resolution, 'rerun requested by the user on the dashboard');
    assert.ok(h.events.some((event) => event.repo_id === 'default'));

    const gone = await raiseAttention(dir, { kind: 'failure', summary: 'Gone', action: 'Retry', source: { type: 'task', task_key: 'default#77' } });
    assert.equal((await post(h.port, '/api/actions/attention', { id: gone.id, action: 'retry' })).status, 404);
    assert.equal((await post(h.port, '/api/actions/attention', { id: 'ffffffffff', action: 'resolve' })).status, 404);
    assert.equal((await post(h.port, '/api/actions/attention', { id: plain.id, action: 'snooze' })).status, 400);
    assert.equal((await post(h.port, '/api/actions/attention', { id: plain.id, action: 'resolve' }, { 'Content-Type': 'application/json' })).status, 403);
  } finally {
    await h.close();
  }
});

test('GET and HEAD routes are unaffected; other methods get 405 with the right Allow', async () => {
  const h = await harness([task('default#42')]);
  try {
    const overview = await request(h.port, 'GET', '/api/overview');
    assert.equal(overview.status, 200);
    assert.equal((await request(h.port, 'HEAD', '/api/overview')).status, 200);
    // GET on an action route still falls through to the read API's 404, as before.
    const getAction = await request(h.port, 'GET', '/api/actions/task');
    assert.equal(getAction.status, 404);
    assert.deepEqual(getAction.json(), { error: 'not found' });

    const putAction = await request(h.port, 'PUT', '/api/actions/task', '{}', ACTION_HEADERS);
    assert.equal(putAction.status, 405);
    assert.equal(putAction.headers.allow, 'POST');
    const optionsAction = await request(h.port, 'OPTIONS', '/api/actions/attention');
    assert.equal(optionsAction.status, 405);
    assert.equal(optionsAction.headers.allow, 'POST');

    const postBoard = await request(h.port, 'POST', '/api/board', '{}', ACTION_HEADERS);
    assert.equal(postBoard.status, 405);
    assert.equal(postBoard.headers.allow, 'GET, HEAD');
    // A trailing slash is not an action route.
    assert.equal((await post(h.port, '/api/actions/task/', { task_key: 'default/42', action: 'retry' })).status, 405);
    assert.equal(h.factoryCalls(), 0);
  } finally {
    await h.close();
  }
});

test('run_loop starts a scheduled loop by id, even one that never ran, and relays a refusal', async () => {
  const h = await harness([]);
  try {
    const asked: string[] = [];
    let ok = true;
    h.backend.runLoopNow = async (repoId, loopId) => { asked.push(`${repoId}#${loopId}`); return { ok, message: ok ? 'queued' : 'waiting for your answer' }; };
    const started = await post(h.port, '/api/actions/task', { task_key: 'default/loop/nightly', action: 'run_loop' });
    assert.equal(started.status, 200);
    assert.deepEqual(started.json(), { ok: true, resumed: true, message: 'queued' });
    assert.deepEqual(asked, ['default#nightly']);
    ok = false;
    const refused = await post(h.port, '/api/actions/task', { task_key: 'default/loop/nightly', action: 'run_loop' });
    assert.equal(refused.status, 409);
    assert.equal((await post(h.port, '/api/actions/task', { task_key: 'default/42', action: 'run_loop' })).status, 409);
  } finally {
    await h.close();
  }
});

test('close_issue closes the task\'s issue without resuming, posts an optional note, and refuses loops and running tasks', async () => {
  const h = await harness([
    task('default#42'),
    task('default#43', { status: 'agent-running', pause_reason: null }),
    task('default#loop:nightly', { loop_id: 'nightly', issue_number: null }),
  ]);
  try {
    const closed = await post(h.port, '/api/actions/task', { task_key: 'default/42', action: 'close_issue', text: 'done in another PR' });
    assert.equal(closed.status, 200);
    assert.equal(closed.json().resumed, false);
    assert.match(closed.json().message as string, /is closed on GitHub\. Nothing was requeued\.$/);
    assert.deepEqual(h.backend.closed, ['default#42']);
    assert.match(h.backend.comments[0]!.text, /^Closed from the Symphony dashboard:\n\ndone in another PR$/);
    assert.equal(h.backend.resumes.length, 0);

    assert.equal((await post(h.port, '/api/actions/task', { task_key: 'default/43', action: 'close_issue' })).status, 409);
    assert.equal((await post(h.port, '/api/actions/task', { task_key: 'default/loop/nightly', action: 'close_issue' })).status, 409);
    h.backend.issueOpen = false;
    const gone = await post(h.port, '/api/actions/task', { task_key: 'default/42', action: 'close_issue' });
    assert.equal(gone.status, 409);
    assert.match(gone.json().error as string, /not an open issue any more/);
    assert.deepEqual(h.backend.closed, ['default#42']);
  } finally {
    await h.close();
  }
});

test('a triage reminder can queue or close its issue, which also dismisses the reminder', async () => {
  const h = await harness([]);
  const dir = attentionDirFor(h.workflowPath);
  const raise = (number: number) => raiseAttention(dir, {
    key: `decision:triage:default#${number}`, kind: 'decision', summary: `default#${number} is p1`, action: 'Reply to queue it',
    source: { type: 'task', repo_id: 'default', ref: `default#${number}`, url: `https://github.com/mangoappstudio/mdedit/issues/${number}` },
  });
  try {
    const first = await raise(7);
    const queued = await post(h.port, '/api/actions/attention', { id: first.id, action: 'queue' });
    assert.equal(queued.status, 200);
    assert.match(queued.json().message as string, /^default#7 is queued for an agent/);
    assert.deepEqual(h.backend.queued, ['default#7']);
    assert.equal((await readAttention(dir, first.id))?.status, 'resolved');

    const second = await raise(8);
    // An agent's own reminder about the same issue, and one about another issue.
    const advice = await raiseAttention(dir, { kind: 'decision', summary: 'Stale run', action: 'Close #8 by hand', source: { type: 'agent', repo_id: 'default', ref: 'mangoappstudio/mdedit#8', url: null } });
    const elsewhere = await raiseAttention(dir, { kind: 'decision', summary: 'Other', action: 'Look at #10', source: { type: 'agent', repo_id: 'default', ref: 'mangoappstudio/mdedit#10', url: null } });
    const closed = await post(h.port, '/api/actions/attention', { id: second.id, action: 'close_issue' });
    assert.equal(closed.status, 200);
    assert.deepEqual(h.backend.closed, ['default#8']);
    assert.equal((await readAttention(dir, second.id))?.status, 'resolved');
    assert.equal((await readAttention(dir, advice.id))?.status, 'resolved', 'every reminder about the closed issue goes');
    assert.equal((await readAttention(dir, elsewhere.id))?.status, 'open');
    assert.ok((await readHandledItems(handledItemsFileFor(h.workflowPath)))['default/8'], "the issue's own card leaves the inbox at once");

    // The issue cannot be queued: say so and keep the reminder.
    const third = await raise(9);
    h.backend.issueOpen = false;
    const refused = await post(h.port, '/api/actions/attention', { id: third.id, action: 'queue' });
    assert.equal(refused.status, 409);
    assert.equal((await readAttention(dir, third.id))?.status, 'open');

    // An item that is not about an issue has nothing to queue or close.
    const plain = await raiseAttention(dir, { kind: 'connection', summary: 'PostHog is not connected', action: 'Connect it', source: { type: 'system' } });
    assert.equal((await post(h.port, '/api/actions/attention', { id: plain.id, action: 'close_issue' })).status, 409);
  } finally {
    await h.close();
  }
});

test('acting on a task records it as handled, unless it could not be requeued', async () => {
  const h = await harness([task('default#42'), task('default#43'), task('default#44')]);
  const file = handledItemsFileFor(h.workflowPath);
  try {
    await post(h.port, '/api/actions/task', { task_key: 'default/42', action: 'reply', text: 'sqlite' });
    await post(h.port, '/api/actions/task', { task_key: 'default/43', action: 'close_issue' });
    h.backend.resumeResult = false;
    await post(h.port, '/api/actions/task', { task_key: 'default/44', action: 'reply', text: 'sqlite' });
    const handled = await readHandledItems(file);
    assert.deepEqual(Object.keys(handled).sort(), ['default/42', 'default/43']);
    // A closed issue stays hidden far longer than a requeue, which the next poll confirms.
    assert.ok(Date.parse(handled['default/43']!.until) - Date.parse(handled['default/42']!.until) > 20 * 60 * 60_000);
  } finally {
    await h.close();
  }
});

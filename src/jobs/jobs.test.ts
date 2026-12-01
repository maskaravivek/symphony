import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { Orchestrator } from '../orchestrator/orchestrator.js';
import { loadWorkflowFromFile } from '../workflow/loadWorkflow.js';
import { readLoopState, recordLoopInput, requestLoopResume, scanLoopStates } from '../loops/state.js';
import { cancelJob, createJob, listJobs, requestWake, sleepUnlessWoken, withJobLoops } from './jobs.js';

async function workflow(command: string) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'symphony-jobs-'));
  const workflowPath = path.join(root, 'WORKFLOW.md');
  await fs.writeFile(workflowPath, `---
tracker:
  kind: github
  owner: example
  repo: app
  token: token
  api_base_url: https://api.github.test
  required_labels: [ready-for-agent]
workspace:
  root: ${path.join(root, 'workspaces')}
agents:
  default: codex
  providers:
    codex:
      command: ${command}
---

Issue prompt.
`, 'utf8');
  return { root, workflowPath, config: (await loadWorkflowFromFile(workflowPath)).config };
}

async function waitFor(predicate: () => Promise<boolean>, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.equal(await predicate(), true);
}

async function withFakeGithub<T>(fn: () => Promise<T>): Promise<T> {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } });
  try {
    return await fn();
  } finally {
    globalThis.fetch = originalFetch;
  }
}

test('jobs are recorded, listed, merged into the loop list and validated', async () => {
  const { config } = await workflow("'true'");
  await assert.rejects(() => createJob(config, { prompt: '   ' }), /needs a prompt/);
  await assert.rejects(() => createJob(config, { prompt: 'x', provider: 'nope' }), /Unknown agent provider/);
  const job = await createJob(config, { prompt: 'Reproduce the export crash\nDetails follow', provider: 'codex' });
  assert.match(job.id, /^job-[a-f0-9]{8}$/);
  assert.equal(job.title, 'Reproduce the export crash');
  assert.deepEqual((await listJobs(config)).map((j) => j.id), [job.id]);
  const merged = await withJobLoops(config);
  assert.equal(merged.loops.length, config.loops.length + 1);
  assert.equal(merged.loops.at(-1)!.enabled, true);
  await cancelJob(config, job.id);
  assert.equal((await withJobLoops(config)).loops.at(-1)!.enabled, false);
});

test('a wake request ends the orchestrator sleep early', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'symphony-wake-'));
  const started = Date.now();
  setTimeout(() => { void requestWake(root); }, 100);
  await sleepUnlessWoken(10_000, () => [root], () => false, 50);
  assert.ok(Date.now() - started < 2_000);
});

test('a job runs once, reports its result, and a reply resumes it with the saved input', async () => {
  const command = `bash -lc 'echo run >> job-runs.txt; cp "$SYMPHONY_PROMPT_PATH" last-prompt.md; echo "Found the crash in export.ts" > "$SYMPHONY_LAST_MESSAGE_PATH"'`;
  const { root, workflowPath, config } = await workflow(command);
  const job = await createJob(config, { prompt: 'Reproduce the export crash', title: 'Export crash' });
  const workspace = path.join(root, 'workspaces', '_loops', job.id);
  const runs = path.join(workspace, 'job-runs.txt');

  await withFakeGithub(async () => {
    const first = new Orchestrator({ workflowPath, repoId: 'app' });
    await first.tickOnce({ maxNewDispatches: 1 });
    await waitFor(async () => (await readLoopState(config, job.id))?.status === 'completed');
    await first.tickOnce({ maxNewDispatches: 1 });
    await first.shutdown('test');
  });
  assert.equal((await fs.readFile(runs, 'utf8')).trim(), 'run');
  const prompt = await fs.readFile(path.join(workspace, 'last-prompt.md'), 'utf8');
  assert.match(prompt, /# Symphony Job: job-/);
  assert.match(prompt, /Reproduce the export crash/);
  const state = await readLoopState(config, job.id);
  assert.equal(state?.issue_title, 'Job: Export crash');
  assert.equal((await scanLoopStates(config)).some((s) => s.loop_id === job.id), true);

  // A Telegram reply to the result stores the input and requeues the same job.
  await recordLoopInput(config, job.id, state!.session_id, 'marker-1', 'Now try it on the iPad build');
  assert.equal(await requestLoopResume(config, job.id, state!.session_id), true);
  await withFakeGithub(async () => {
    const second = new Orchestrator({ workflowPath, repoId: 'app' });
    await second.tickOnce({ maxNewDispatches: 1 });
    await waitFor(async () => (await fs.readFile(runs, 'utf8').catch(() => '')).trim().split('\n').length === 2
      && (await readLoopState(config, job.id))?.status === 'completed');
    await second.shutdown('test');
  });
  assert.match(await fs.readFile(path.join(workspace, 'last-prompt.md'), 'utf8'), /Now try it on the iPad build/);
});

test('cancelling a running job stops its agent and marks it cancelled', async () => {
  const { workflowPath, config } = await workflow(`bash -lc 'sleep 30'`);
  const job = await createJob(config, { prompt: 'Long investigation' });
  await withFakeGithub(async () => {
    const orchestrator = new Orchestrator({ workflowPath, repoId: 'app' });
    await orchestrator.tickOnce({ maxNewDispatches: 1 });
    await waitFor(async () => (await readLoopState(config, job.id))?.status === 'agent-running');
    await cancelJob(config, job.id);
    await orchestrator.tickOnce({ maxNewDispatches: 1 });
    await waitFor(async () => (await readLoopState(config, job.id))?.status === 'cancelled');
    await orchestrator.tickOnce({ maxNewDispatches: 1 });
    assert.equal((await readLoopState(config, job.id))?.status, 'cancelled');
    await orchestrator.shutdown('test');
  });
  assert.equal(await requestLoopResume(config, job.id, (await readLoopState(config, job.id))!.session_id), false);
});

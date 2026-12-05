import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import type { WorkflowConfig } from '../workflow/types.js';
import { clearRunNow, loopDescription, requestLoopRun, runNowRequested } from './runNow.js';

test('a run-now request is recorded once, wakes the orchestrator, and is refused for unknown or waiting loops', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'symphony-run-now-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const config = {
    workspace: { root },
    loops: [{ id: 'weekly-qa', enabled: false, interval_ms: 604_800_000, prompt: 'Run QA.', provider: null }],
  } as unknown as WorkflowConfig;

  assert.equal(await requestLoopRun(config, 'missing'), 'unknown');
  assert.equal(await runNowRequested(config, 'weekly-qa'), false);
  assert.equal(await requestLoopRun(config, 'weekly-qa'), 'requested');
  assert.equal(await runNowRequested(config, 'weekly-qa'), true);
  await fs.access(path.join(root, '.symphony', 'jobs', '.wake'));
  assert.equal(await requestLoopRun(config, 'weekly-qa'), 'already_requested');
  await clearRunNow(config, 'weekly-qa');
  assert.equal(await runNowRequested(config, 'weekly-qa'), false);

  const workspace = path.join(root, '_loops', 'weekly-qa', '.symphony');
  await fs.mkdir(workspace, { recursive: true });
  await fs.writeFile(path.join(workspace, 'run.json'), JSON.stringify({ status: 'paused', loop_id: 'weekly-qa', workspace_path: path.dirname(workspace) }));
  assert.equal(await requestLoopRun(config, 'weekly-qa'), 'paused');
  assert.equal(await runNowRequested(config, 'weekly-qa'), false);
});

test('a loop is described by its description, else the first sentence of its prompt, kept short', () => {
  assert.equal(loopDescription({ description: ' Weekly QA pass. ', prompt: 'ignored' }), 'Weekly QA pass.');
  assert.equal(loopDescription({ prompt: 'Read the guide,\n then file one issue. Do not edit code.' }), 'Read the guide, then file one issue.');
  assert.equal(loopDescription({ prompt: 'no full stop here' }), 'no full stop here');
  assert.equal(loopDescription({ prompt: `${'word '.repeat(80)}.` }).length, 180);
  assert.equal(loopDescription({ description: 'x'.repeat(260), prompt: 'p' }).length, 260);
});

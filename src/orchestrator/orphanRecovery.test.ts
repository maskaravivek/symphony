import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { readRunState, writeRunState, type RunState } from '../status/runState.js';
import { loadWorkflowFromFile } from '../workflow/loadWorkflow.js';
import { Orchestrator } from './orchestrator.js';

async function writeWorkflow(workspaceRoot: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'symphony-orphan-workflow-'));
  const workflowPath = path.join(dir, 'WORKFLOW.md');
  await fs.writeFile(workflowPath, `---
tracker:
  kind: github
  owner: mangoappstudio
  repo: mdedit
  token: token
  api_base_url: https://api.github.test
  active_states: [open]
  terminal_states: [closed]
workspace:
  root: ${workspaceRoot}
agents:
  default: codex
  providers:
    codex:
      command: echo should-not-run
---

Prompt body
`, 'utf8');
  return workflowPath;
}

async function writeSlot(root: string, name: string, overrides: Partial<RunState>): Promise<string> {
  const workspacePath = path.join(root, name);
  await fs.mkdir(path.join(workspacePath, '.symphony'), { recursive: true });
  await writeRunState(workspacePath, {
    repo_id: null, owner: 'mangoappstudio', repo: 'mdedit',
    issue_id: 'I_2049', issue_number: 2049, issue_identifier: 'mangoappstudio/mdedit#2049',
    issue_url: 'https://github.test/mangoappstudio/mdedit/issues/2049',
    labels: ['agent-running'], workflow_state: 'agent-running', workspace_path: workspacePath,
    attempt: 1, session_id: `session-${name}`, agent_provider: 'codex', agent_thread_id: null, agent_mode: 'autonomous',
    agent_log_path: null, codex_thread_id: null, codex_mode: 'autonomous', pause_reason: null, worker_pid: null,
    status: 'completed', started_at: '2026-12-05T20:31:32.000Z', finished_at: '2026-12-05T20:32:12.000Z',
    last_exit_code: 0, last_signal: null, last_error: null, prompt_path: null, agent_output_path: null,
    codex_jsonl_path: null, last_message_path: null, last_seen_comment_id: null, status_comment_id: null,
    last_handoff_at: null, updated_at: '2026-12-05T20:32:12.000Z',
    ...overrides,
  } as RunState);
  return workspacePath;
}

test('an orphaned claim recovers the pool slot still marked running, not the issue folder of an earlier run', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'symphony-orphan-root-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  // Run A finished in the issue's own folder; run B then ran in a pool slot and was killed mid-run.
  const own = await writeSlot(root, 'mangoappstudio_mdedit_2049', {});
  const pool = await writeSlot(root, '_pool_2', {
    status: 'agent-running', worker_pid: 2_147_483_000, started_at: '2026-12-05T20:38:11.000Z',
    finished_at: null, updated_at: '2026-12-05T20:38:15.000Z',
  });

  const { config } = await loadWorkflowFromFile(await writeWorkflow(root));
  const orchestrator = new Orchestrator({ workflowPath: '/unused/WORKFLOW.md' });
  const labelled: unknown[] = [];
  Object.assign(orchestrator as object, { applyLabels: async (...args: unknown[]) => { labelled.push(args.slice(1)); } });
  const issue = {
    id: 'I_2049', identifier: 'mangoappstudio/mdedit#2049', number: 2049, title: 'Move jobs to self-hosted runners',
    state: 'open', labels: ['agent-running'], url: 'https://github.test/mangoappstudio/mdedit/issues/2049',
  };
  const tracker = { fetchIssuesByStates: async () => [issue] };
  const workspaceManager = { ensureWorkspace: async () => { throw new Error('the slot is already known'); } };

  await (orchestrator as unknown as {
    reconcileOrphanedClaims(c: typeof config, tr: typeof tracker, wm: typeof workspaceManager): Promise<void>;
  }).reconcileOrphanedClaims(config, tracker, workspaceManager);

  assert.equal((await readRunState(pool))?.status, 'cancelled', 'the killed run no longer reserves its slot');
  assert.equal((await readRunState(own))?.status, 'completed', 'the earlier finished run is left as it was');
  assert.deepEqual(labelled, [[2049, { add: ['ready-for-agent'], remove: ['agent-running'] }]]);
});

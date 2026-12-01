import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { claudeSessionTranscriptPath } from '../runner/claudeEvents.js';
import { readRunState, writeRunState, type RunState } from '../status/runState.js';
import { Orchestrator } from './orchestrator.js';

const OLD_SESSION = '11111111-2222-4333-8444-555555555555';
const NEW_SESSION = '66666666-7777-4888-8999-aaaaaaaaaaaa';
const API = 'https://api.github.test/repos/mangoappstudio/mdedit';

function jsonResponse(value: unknown): Response {
  return new Response(JSON.stringify(value), { status: 200, headers: { 'content-type': 'application/json' } });
}

function issuePayload(labels: string[]) {
  return {
    id: 50,
    node_id: 'I_50',
    number: 50,
    title: 'Answered question',
    state: 'open',
    labels: labels.map((name) => ({ name })),
    html_url: 'https://github.test/mangoappstudio/mdedit/issues/50',
    repository_url: API,
  };
}

// A fake `claude` records its arguments and prints the stream-json init event, like `claude -p --output-format stream-json`.
async function writeWorkflow(workspaceRoot: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'symphony-claude-resume-workflow-'));
  const workflowPath = path.join(dir, 'WORKFLOW.md');
  await fs.writeFile(
    workflowPath,
    `---
tracker:
  kind: github
  owner: mangoappstudio
  repo: mdedit
  token: token
  api_base_url: https://api.github.test
  active_states: [open]
  terminal_states: [closed]
  required_labels: [ready-for-agent]
  ignored_labels: [blocked, ready-for-human, wontfix]
workspace:
  root: ${workspaceRoot}
agents:
  default: claude
  providers:
    claude:
      provider_kind: claude
      command: bash -lc 'claude() { mkdir -p .symphony; printf "%s" "$*" > .symphony/last_message.md; printf "%s\\n" "{\\"type\\":\\"system\\",\\"subtype\\":\\"init\\",\\"session_id\\":\\"${NEW_SESSION}\\"}"; sleep 0.3; }; claude -p --model test'
---

Issue {{ issue.identifier }}
`,
    'utf8',
  );
  return workflowPath;
}

async function writePausedState(workspacePath: string): Promise<void> {
  await fs.mkdir(path.join(workspacePath, '.symphony'), { recursive: true });
  const state: RunState = {
    repo_id: null,
    owner: 'mangoappstudio',
    repo: 'mdedit',
    issue_id: '50',
    issue_number: 50,
    issue_identifier: 'mangoappstudio/mdedit#50',
    issue_url: 'https://github.test/mangoappstudio/mdedit/issues/50',
    labels: ['needs-info'],
    workflow_state: 'needs-info',
    workspace_path: workspacePath,
    attempt: 1,
    session_id: 'session-50',
    agent_provider: 'claude',
    agent_provider_group: 'claude',
    agent_provider_kind: 'claude',
    agent_thread_id: OLD_SESSION,
    agent_mode: 'autonomous',
    agent_log_path: path.join(workspacePath, '.symphony', 'claude.log'),
    codex_thread_id: null,
    codex_mode: null,
    pause_reason: 'needs-info',
    worker_pid: null,
    status: 'paused',
    started_at: '2026-11-30T00:00:00.000Z',
    finished_at: '2026-11-30T00:01:00.000Z',
    last_exit_code: 0,
    last_signal: null,
    last_error: null,
    prompt_path: path.join(workspacePath, '.symphony', 'prompt.md'),
    agent_output_path: path.join(workspacePath, '.symphony', 'claude.log'),
    codex_jsonl_path: null,
    last_message_path: path.join(workspacePath, '.symphony', 'last_message.md'),
    last_seen_comment_id: 100,
    status_comment_id: 200,
    last_handoff_at: null,
    updated_at: '2026-11-30T00:01:00.000Z',
  };
  await writeRunState(workspacePath, state);
}

async function waitFor(predicate: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.equal(await predicate(), true);
}

async function runAnsweredQuestion(withTranscript: boolean): Promise<{ args: string; state: RunState | null }> {
  const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'symphony-claude-resume-workspace-'));
  const configDir = await fs.mkdtemp(path.join(os.tmpdir(), 'symphony-claude-config-'));
  const workflowPath = await writeWorkflow(workspaceRoot);
  const workspacePath = path.join(workspaceRoot, 'mangoappstudio_mdedit_50');
  await writePausedState(workspacePath);
  if (withTranscript) {
    const transcript = claudeSessionTranscriptPath(await fs.realpath(workspacePath), OLD_SESSION, { CLAUDE_CONFIG_DIR: configDir });
    await fs.mkdir(path.dirname(transcript), { recursive: true });
    await fs.writeFile(transcript, '{}\n');
  }

  const originalFetch = globalThis.fetch;
  const originalConfigDir = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = configDir;
  let labelsAfterRun = false;
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (method === 'GET' && url === `${API}/issues?state=open&labels=ready-for-agent&per_page=50`) {
      return jsonResponse([issuePayload(['ready-for-agent'])]);
    }
    if (method === 'GET' && /\/(issues|pulls)\?state=open&per_page=50$/.test(url)) return jsonResponse([]);
    if (method === 'GET' && url === `${API}/issues/50`) return jsonResponse(issuePayload(['agent-running']));
    if (method === 'GET' && url.startsWith(`${API}/issues/50/`)) return jsonResponse([]);
    if (method === 'POST' && url === `${API}/issues/50/labels`) {
      const body = JSON.parse(String(init?.body ?? '{}')) as { labels?: string[] };
      if (body.labels?.includes('ready-for-human')) labelsAfterRun = true;
      return jsonResponse([]);
    }
    if (method === 'DELETE' && url.startsWith(`${API}/issues/50/labels/`)) return new Response(null, { status: 204 });
    if ((method === 'POST' && url === `${API}/issues/50/comments`) || (method === 'PATCH' && url.startsWith(`${API}/issues/comments/`))) {
      return jsonResponse({ id: 700, body: '', html_url: 'https://github.test/comment/700' });
    }
    throw new Error(`Unexpected fetch ${method} ${url}`);
  };

  try {
    const orchestrator = new Orchestrator({ workflowPath });
    await orchestrator.tickOnce();
    await waitFor(async () => labelsAfterRun);
    await orchestrator.shutdown('test');
  } finally {
    globalThis.fetch = originalFetch;
    if (originalConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = originalConfigDir;
  }

  return {
    args: await fs.readFile(path.join(workspacePath, '.symphony', 'last_message.md'), 'utf8'),
    state: await readRunState(workspacePath),
  };
}

test('an answered Claude question resumes the saved Claude session', async () => {
  const { args, state } = await runAnsweredQuestion(true);
  assert.equal(args, `-p --resume ${OLD_SESSION} --model test`);
  assert.equal(state?.agent_thread_id, NEW_SESSION);
});

test('a Claude session whose transcript is gone starts fresh and saves the new session ID', async () => {
  const { args, state } = await runAnsweredQuestion(false);
  assert.equal(args, '-p --model test');
  assert.equal(state?.agent_thread_id, NEW_SESSION);
});

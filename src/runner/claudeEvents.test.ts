import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  claudeSessionExists,
  claudeSessionTranscriptPath,
  deriveClaudeResumeCommand,
  extractClaudeSessionId,
} from './claudeEvents.js';

const ID = 'b6e03937-2e3f-4b7d-b7e0-a5fe00f37971';

test('extracts the session ID from the stream-json init event only', () => {
  assert.equal(extractClaudeSessionId(JSON.stringify({ type: 'system', subtype: 'init', session_id: ID, cwd: '/x' })), ID);
  assert.equal(extractClaudeSessionId(JSON.stringify({ type: 'assistant', session_id: ID })), null);
  assert.equal(extractClaudeSessionId(JSON.stringify({ type: 'result', subtype: 'success', session_id: ID })), null);
  assert.equal(extractClaudeSessionId('not json'), null);
});

test('rejects session IDs that are not UUIDs', () => {
  const line = JSON.stringify({ type: 'system', subtype: 'init', session_id: '"; rm -rf / #' });
  assert.equal(extractClaudeSessionId(line), null);
});

test('derives a resume command from the first claude -p invocation', () => {
  assert.equal(
    deriveClaudeResumeCommand(`bash -lc 'claude -p --model opus --output-format stream-json < "{{ symphony.prompt_path }}"'`),
    `bash -lc 'claude -p --resume "{{ symphony.agent_thread_id }}" --model opus --output-format stream-json < "{{ symphony.prompt_path }}"'`,
  );
  assert.equal(
    deriveClaudeResumeCommand('ENV=1\n  claude --print --model fable'),
    'ENV=1\n  claude --print --resume "{{ symphony.agent_thread_id }}" --model fable',
  );
  assert.equal(deriveClaudeResumeCommand('claude-wrapper -p'), null);
  assert.equal(deriveClaudeResumeCommand('./run.sh'), null);
});

test('finds transcripts using Claude Code project folder naming', async () => {
  const configDir = await fs.mkdtemp(path.join(os.tmpdir(), 'claude-config-'));
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'symphony_pool_1.'));
  const env = { CLAUDE_CONFIG_DIR: configDir };
  const realCwd = await fs.realpath(cwd);
  const transcript = claudeSessionTranscriptPath(realCwd, ID, env);
  assert.match(path.basename(path.dirname(transcript)), /^[A-Za-z0-9-]+$/);

  assert.equal(await claudeSessionExists(cwd, ID, env), false);
  await fs.mkdir(path.dirname(transcript), { recursive: true });
  await fs.writeFile(transcript, '{}\n');
  assert.equal(await claudeSessionExists(cwd, ID, env), true);
  assert.equal(await claudeSessionExists(cwd, 'not-a-uuid', env), false);
});

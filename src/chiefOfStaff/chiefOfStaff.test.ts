import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { normalizeChiefOfStaffConfig, type ChiefOfStaffConfig } from './config.js';
import { checkBashCommand, guardDecision } from './guard.js';
import { drainOutbox, enqueueOutbox } from './outbox.js';
import { ChiefOfStaff, chiefOfStaffCommand, splitForTelegram, type ChiefOfStaffMessage } from './runner.js';
import { ensureChiefOfStaffWorkspace } from './workspace.js';
import { claudeSessionTranscriptPath } from '../runner/claudeEvents.js';

const HOME = '/Users/me';
const SESSION_A = 'aaaaaaaa-1111-4222-8333-444444444444';
const SESSION_B = 'bbbbbbbb-1111-4222-8333-444444444444';

test('guard blocks only catastrophic or credential-leaking actions', () => {
  const blocked = [
    'rm -rf ~', 'rm -rf $HOME', 'rm -fr /', 'cd /tmp && rm -rf ~/Documents', 'rm -rf ~/Documents/Projects.nosync',
    'sudo launchctl list', 'cat ~/.ssh/id_ed25519', 'cat ~/.config/symphony/telegram-token',
    'security find-generic-password -s github', 'git push --force origin main', 'git push origin +main',
    'git push origin --delete master', 'gh repo delete me/app --yes', 'dd if=/dev/zero of=/dev/disk2', 'diskutil eraseDisk APFS X disk2',
    'echo hi | sudo tee /etc/hosts',
  ];
  const checkouts = [`${HOME}/Documents/Projects.nosync/mdedit`];
  blocked.push('rm -rf ~/Documents/Projects.nosync/mdedit', 'rm -rf /Users/me/Documents/Projects.nosync/');
  for (const command of blocked) assert.equal(checkBashCommand(command, HOME, checkouts).block, true, command);
  const allowed = [
    'rm -rf ~/Documents/Projects.nosync/mdedit/node_modules', 'rm -rf ./build', 'git push origin cos/fix --force',
    'git push origin main', 'cat ~/.ssh/id_ed25519.pub', 'gh issue create -R me/app -t x -b y', 'launchctl kickstart -k gui/501/com.mangoappstudio.symphony',
    'yarn deploy:staging', 'ls -la ~/.config',
  ];
  for (const command of allowed) assert.equal(checkBashCommand(command, HOME, checkouts).block, false, command);
  assert.equal(guardDecision({ tool_name: 'Read', tool_input: { file_path: `${HOME}/.ssh/id_rsa` } }, HOME).block, true);
  assert.equal(guardDecision({ tool_name: 'Edit', tool_input: { file_path: `${HOME}/.config/symphony/telegram-state/telegram.json` } }, HOME).block, true);
  assert.equal(guardDecision({ tool_name: 'Read', tool_input: { file_path: `${HOME}/Documents/notes.md` } }, HOME).block, false);
});

test('config defaults on and rejects commands it cannot drive', () => {
  const defaults = normalizeChiefOfStaffConfig(undefined, '/tmp/symphony.config.yml');
  assert.equal(defaults.enabled, true);
  assert.match(defaults.command, /claude -p .*stream-json/);
  assert.equal(normalizeChiefOfStaffConfig({ enabled: false, workspace: './cos' }, '/tmp/x/symphony.config.yml').workspace, '/tmp/x/cos');
  assert.throws(() => normalizeChiefOfStaffConfig({ command: 'codex exec -' }, '/tmp/c.yml'), /claude -p/);
  assert.throws(() => normalizeChiefOfStaffConfig({ turn_timeout_ms: 0 }, '/tmp/c.yml'), /positive/);
});

test('resume command and reply splitting', () => {
  assert.equal(chiefOfStaffCommand('claude -p --model x --output-format stream-json', null), 'claude -p --model x --output-format stream-json < "$SYMPHONY_PROMPT_PATH"');
  assert.equal(chiefOfStaffCommand('claude -p --model x', SESSION_A), `claude -p --resume ${SESSION_A} --model x < "$SYMPHONY_PROMPT_PATH"`);
  assert.throws(() => chiefOfStaffCommand('claude -p', 'x; rm -rf ~'), /Invalid/);
  const parts = splitForTelegram(`${'a'.repeat(3000)}\n\n${'b'.repeat(3000)}`, 4000);
  assert.equal(parts.length, 2);
  assert.ok(parts.every((part) => part.length <= 4000));
  assert.ok(splitForTelegram('x'.repeat(50_000), 4000, 3).every((part) => part.length <= 4000));
});

test('outbox delivers in order, keeps items after a failure, and copies files', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cos-outbox-'));
  const file = path.join(dir, 'shot.png');
  await fs.writeFile(file, 'png');
  await enqueueOutbox(dir, { text: 'first' });
  await enqueueOutbox(dir, { text: 'second', filePath: file });
  await fs.rm(file);
  await assert.rejects(() => drainOutbox(dir, async (item) => { if (item.text === 'second') throw new Error('down'); return [1]; }));
  const delivered: string[] = [];
  await drainOutbox(dir, async (item) => {
    delivered.push(`${item.text}:${item.file ? (await fs.readFile(item.file, 'utf8')) : ''}`);
    return [2];
  });
  assert.deepEqual(delivered, ['second:png']);
  await assert.rejects(() => enqueueOutbox(dir, {}), /Nothing to send/);
});

test('workspace setup writes instructions, keeps notes, installs the guard hook', async () => {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'cos-ws-'));
  const options = {
    workspace, configPath: '/x/symphony.config.yml', workflowPath: null, stateDir: '/x/state', node: '/usr/bin/node', cli: '/x/bin/symphony.js', timeZone: 'America/Toronto',
    repos: [{ id: 'mdedit', repository: 'me/mdedit', aliases: [], workflow: '/p/mdedit/WORKFLOW.md', checkout: '/p/mdedit', workspaceRoot: '/w/mdedit', providers: ['codex', 'claude'], defaultProvider: 'codex', requiredLabels: ['ready-for-agent'] }],
  };
  await ensureChiefOfStaffWorkspace(options);
  await fs.writeFile(path.join(workspace, 'NOTES.md'), 'remember: deploys go through staging');
  await ensureChiefOfStaffWorkspace(options);
  assert.equal(await fs.readFile(path.join(workspace, 'NOTES.md'), 'utf8'), 'remember: deploys go through staging');
  const instructions = await fs.readFile(path.join(workspace, 'CLAUDE.md'), 'utf8');
  assert.match(instructions, /### mdedit \(me\/mdedit\)/);
  assert.match(instructions, /symphony job start/);
  const settings = JSON.parse(await fs.readFile(path.join(workspace, '.claude', 'settings.json'), 'utf8'));
  assert.match(settings.hooks.PreToolUse[0].hooks[0].command, /cos-guard$/);
  assert.match(await fs.readFile(path.join(workspace, 'bin', 'symphony'), 'utf8'), /\/x\/bin\/symphony\.js/);
});

// A fake `claude` that records its arguments and prompt, then prints stream-json like the real CLI.
function fakeClaude(dir: string, reply: string, sleepSeconds = 0): string {
  return `claude() { printf "%s\\n" "$*" >> ${JSON.stringify(path.join(dir, 'args.log'))}; cat > ${JSON.stringify(path.join(dir, 'prompt.log'))}; ` +
    `if [ -n "$SYMPHONY_TELEGRAM_STATE_DIR" ]; then symphony_progress=1; fi; ` +
    `sid=${SESSION_B}; case "$*" in *--resume*) sid=$(printf "%s" "$*" | sed -E "s/.*--resume ([^ ]+).*/\\1/");; esac; ` +
    `printf "%s\\n" "{\\"type\\":\\"system\\",\\"subtype\\":\\"init\\",\\"session_id\\":\\"$sid\\"}"; sleep ${sleepSeconds}; ` +
    `printf "%s\\n" "{\\"type\\":\\"result\\",\\"subtype\\":\\"success\\",\\"is_error\\":false,\\"result\\":\\"${reply}\\"}"; }; ` +
    'claude -p --output-format stream-json';
}

async function setup(reply = 'On it: created mdedit#12', sleepSeconds = 0) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cos-run-'));
  const workspace = path.join(root, 'workspace');
  const stateDir = path.join(root, 'state');
  const claudeConfig = path.join(root, 'claude');
  await fs.mkdir(path.join(workspace, 'bin'), { recursive: true });
  const config: ChiefOfStaffConfig = {
    enabled: true, command: fakeClaude(root, reply, sleepSeconds), workspace, turn_timeout_ms: 20_000, session_max_age_ms: 7 * 86_400_000,
  };
  const sent: string[] = [];
  const reactions: Array<[number, string | undefined]> = [];
  const remembered: number[] = [];
  const open = () => ChiefOfStaff.open({
    config, stateDir, timeZone: 'America/Toronto',
    env: { CLAUDE_CONFIG_DIR: claudeConfig, PATH: process.env.PATH ?? '' },
    telegram: { send: async (text) => { sent.push(text); return 1000 + sent.length; }, react: async (id, emoji) => { reactions.push([id, emoji]); } },
    onSent: async (ids) => { remembered.push(...ids); },
  });
  return { root, workspace, stateDir, claudeConfig, config, sent, reactions, remembered, open };
}

const message = (update: number, text: string, extra: Partial<ChiefOfStaffMessage> = {}): ChiefOfStaffMessage =>
  ({ update_id: update, message_id: update * 10, text, attachments: [], received_at: '2026-12-01T15:00:00Z', ...extra });

async function settle(cos: ChiefOfStaff): Promise<void> {
  const deadline = Date.now() + 10_000;
  await cos.pump();
  while (cos.busy && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(cos.busy, false);
}

test('a message starts a turn, the reply is sent and remembered, and the session resumes next time', async () => {
  const f = await setup();
  const cos = await f.open();
  assert.equal(await cos.enqueue(message(1, 'start the export fix in mdedit', { reply_to_text: 'Earlier summary' })), true);
  assert.equal(await cos.enqueue(message(1, 'duplicate update')), false);
  assert.deepEqual(f.reactions, [[10, '👀']]);
  await settle(cos);
  assert.deepEqual(f.sent, ['On it: created mdedit#12']);
  assert.deepEqual(f.remembered, [1001]);
  assert.equal(cos.state.session_id, SESSION_B);
  const prompt = await fs.readFile(path.join(f.root, 'prompt.log'), 'utf8');
  assert.match(prompt, /start the export fix in mdedit/);
  assert.match(prompt, /> Earlier summary/);
  assert.match(prompt, /new conversation\. Read NOTES\.md/);

  // The transcript exists, so the next turn resumes the same conversation.
  const transcript = claudeSessionTranscriptPath(await fs.realpath(f.workspace), SESSION_B, { CLAUDE_CONFIG_DIR: f.claudeConfig });
  await fs.mkdir(path.dirname(transcript), { recursive: true });
  await fs.writeFile(transcript, '{}\n');
  await cos.enqueue(message(2, 'and deploy ratelens'));
  await settle(cos);
  const args = (await fs.readFile(path.join(f.root, 'args.log'), 'utf8')).trim().split('\n');
  assert.equal(args[0], '-p --output-format stream-json');
  assert.equal(args[1], `-p --resume ${SESSION_B} --output-format stream-json`);
  assert.doesNotMatch(await fs.readFile(path.join(f.root, 'prompt.log'), 'utf8'), /new conversation/);

  await cos.reset();
  await cos.enqueue(message(3, 'fresh start'));
  await settle(cos);
  assert.equal((await fs.readFile(path.join(f.root, 'args.log'), 'utf8')).trim().split('\n')[2], '-p --output-format stream-json');
});

test('progress sent through the outbox goes out before the final reply', async () => {
  const f = await setup('All done');
  const cos = await f.open();
  await enqueueOutbox(f.stateDir, { text: 'Working on it' });
  await cos.enqueue(message(5, 'deploy'));
  await settle(cos);
  assert.deepEqual(f.sent, ['Working on it', 'All done']);
});

test('/stop ends a running turn; a shutdown keeps the messages for a flagged retry', async () => {
  const f = await setup('late reply', 20);
  const cos = await f.open();
  await cos.enqueue(message(7, 'long task'));
  await cos.pump();
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(await cos.stop(), true);
  assert.match(f.sent.at(-1)!, /^Stopped\./);
  assert.equal(cos.state.in_flight, null);
  assert.equal(await cos.stop(), false);

  await cos.enqueue(message(8, 'another long task'));
  await cos.pump();
  await new Promise((resolve) => setTimeout(resolve, 300));
  await cos.stop('shutdown');
  assert.equal((cos.state.in_flight as ChiefOfStaffMessage[] | null)?.[0]?.update_id, 8);

  const restarted = await f.open();
  assert.equal(restarted.state.in_flight, null);
  assert.equal(restarted.state.queue[0]?.update_id, 8);
  assert.equal(restarted.state.interrupted, true);
});

test('a failed turn tells the user and is not retried', async () => {
  const f = await setup();
  f.config.command = 'claude() { exit 3; }; claude -p --output-format stream-json';
  const cos = await f.open();
  await cos.enqueue(message(9, 'do the thing'));
  await settle(cos);
  assert.match(f.sent.at(-1)!, /couldn't finish that \(exit code 3\)/);
  assert.equal(cos.state.queue.length, 0);
  assert.equal(cos.state.in_flight, null);
});

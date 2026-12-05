import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  attentionDirFor, attentionKey, formatAttentionMessage, issueTaskKey, listAttention, markAttentionNotified, parseAttentionBlocks,
  raiseAttention, readAttention, resolveAttention,
} from './attention.js';

async function tempDir(t: test.TestContext): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'symphony-attention-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return path.join(dir, 'attention');
}

test('parses every attention block, multi-line fields and unknown kinds', () => {
  const message = `Done with the health pass.

SYMPHONY_ATTENTION
kind: connection
topic: posthog
summary: PostHog isn't connected, so browser errors weren't checked
action: Authorize the PostHog connector in claude.ai.
  Then rerun the loop.
END_SYMPHONY_ATTENTION

SYMPHONY_ATTENTION
kind: something-new
summary: Seven accounts expire from the review queue
action: Review the queue
deadline: 2026-12-06T08:00:00Z
END_SYMPHONY_ATTENTION

SYMPHONY_ATTENTION
kind: permission
summary: missing action field
END_SYMPHONY_ATTENTION`;
  const blocks = parseAttentionBlocks(message);
  assert.equal(blocks.length, 2, 'blocks without an action are ignored');
  assert.deepEqual(blocks[0], {
    kind: 'connection', topic: 'posthog', summary: "PostHog isn't connected, so browser errors weren't checked",
    action: 'Authorize the PostHog connector in claude.ai.\nThen rerun the loop.', deadline: null,
  });
  assert.equal(blocks[1]!.kind, 'other');
  assert.equal(blocks[1]!.deadline, '2026-12-06T08:00:00.000Z');
  assert.deepEqual(parseAttentionBlocks('no blocks here'), []);
  assert.deepEqual(parseAttentionBlocks(null), []);
});

test('connections are one problem across repositories; other kinds stay with their source', () => {
  const posthog = (repo: string) => attentionKey({ kind: 'connection', topic: 'PostHog', summary: 'x', source: { type: 'loop', repo_id: repo, ref: 'weekly' } });
  assert.equal(posthog('mdedit'), posthog('ratelens'));
  assert.equal(posthog('mdedit'), 'connection:posthog');
  const decision = (repo: string) => attentionKey({ kind: 'decision', topic: 'pricing', summary: 'x', source: { type: 'task', repo_id: repo, ref: `${repo}#1` } });
  assert.notEqual(decision('mdedit'), decision('ratelens'));
});

test('raising the same problem refreshes the open item; resolving and raising again reopens it for delivery', async (t) => {
  const dir = await tempDir(t);
  const input = { kind: 'connection' as const, topic: 'posthog', summary: 'PostHog missing', action: 'Authorize it', source: { type: 'loop' as const, repo_id: 'mdedit', ref: 'weekly' } };
  const first = await raiseAttention(dir, input, new Date('2026-12-05T00:00:00Z'));
  assert.equal(first.count, 1);
  assert.equal(first.notified_at, null);
  await markAttentionNotified(dir, first.id, new Date('2026-12-05T00:01:00Z'));

  const again = await raiseAttention(dir, { ...input, source: { type: 'task', repo_id: 'ratelens', ref: 'ratelens#4' } }, new Date('2026-12-05T01:00:00Z'));
  assert.equal(again.id, first.id);
  assert.equal(again.count, 2);
  assert.equal(again.notified_at, '2026-12-05T00:01:00.000Z', 'a refresh does not trigger another message');
  assert.equal(again.first_seen, '2026-12-05T00:00:00.000Z');
  assert.equal((await listAttention(dir)).length, 1);

  assert.equal((await resolveAttention(dir, first.id, 'fixed'))?.status, 'resolved');
  assert.equal(await resolveAttention(dir, first.id, 'fixed'), null, 'resolving twice is a no-op');
  assert.deepEqual(await listAttention(dir), []);
  assert.equal((await listAttention(dir, { status: 'all' })).length, 1);

  const reopened = await raiseAttention(dir, input, new Date('2026-12-06T00:00:00Z'));
  assert.equal(reopened.status, 'open');
  assert.equal(reopened.count, 1);
  assert.equal(reopened.notified_at, null, 'a reopened item is delivered again');
  assert.equal((await readAttention(dir, 'connection:posthog'))?.id, first.id, 'items can be read by key');
});

test('the store sits next to the config and messages say what to do', () => {
  assert.equal(attentionDirFor('/srv/symphony/symphony.config.yml'), '/srv/symphony/.symphony/attention');
  const text = formatAttentionMessage({
    id: 'abc', key: 'failure:loop:mdedit:weekly', kind: 'failure', summary: 'Loop stopped', action: 'Fix it',
    deadline: '2026-12-06T08:00:00.000Z', source: { type: 'loop', repo_id: 'mdedit', ref: 'weekly', task_key: 'mdedit#loop:weekly' },
    status: 'open', first_seen: '', last_seen: '', count: 3, notified_at: null, resolved_at: null, resolution: null,
  });
  assert.match(text, /^Needs your attention · Failure \(seen 3×\)/);
  assert.match(text, /From: mdedit weekly/);
  assert.match(text, /What to do: Fix it/);
  assert.match(text, /Deadline: 2026-12-06 08:00 UTC/);
  assert.match(text, /"retry" to run it again/);
});

test('a command-line reminder links to an issue only when --repo and an issue ref are given', () => {
  assert.equal(issueTaskKey('ai-photographer', 'maskaravivek/ai-photographer#34'), 'ai-photographer#34');
  assert.equal(issueTaskKey('ai-photographer', '#34'), 'ai-photographer#34');
  assert.equal(issueTaskKey('ai-photographer', ' 34 '), 'ai-photographer#34');
  assert.equal(issueTaskKey(null, '#34'), null);
  assert.equal(issueTaskKey('ai-photographer', 'weekly'), null);
  assert.equal(issueTaskKey('ai-photographer', 'loop:weekly'), null);
  assert.equal(issueTaskKey('ai-photographer', '#0'), null);
  assert.equal(issueTaskKey('ai-photographer', null), null);
});

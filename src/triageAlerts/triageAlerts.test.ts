import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { RaiseAttentionInput } from '../attention/attention.js';
import type { WatchIssue } from '../buildWatch/buildWatch.js';
import {
  HANDLED_LABELS, readTriageAlertsState, runTriageAlerts, triageAttentionKey, urgentPriorityLabels, writeTriageAlertsState, type TriageAlertsState,
} from './triageAlerts.js';

const NOW = new Date('2026-12-05T12:00:00Z');
const PRIORITIES = { 'priority:p0': 1, 'priority:p1': 2, 'priority:p2': 3 };

function issue(number: number, labels: string[], created_at = '2026-12-01T00:00:00Z'): WatchIssue {
  return { number, title: `Issue ${number}`, body: '', url: `https://github.com/acme/app/issues/${number}`, labels, created_at };
}

function harness(issues: WatchIssue[]) {
  const raised: RaiseAttentionInput[] = [];
  const resolved: string[] = [];
  const queried: string[] = [];
  const github = {
    repository: 'acme/app',
    listOpenIssuesWithLabel: async (label: string) => {
      queried.push(label);
      return issues.filter((candidate) => candidate.labels?.includes(label));
    },
  };
  const run = (state: TriageAlertsState, now = NOW) => runTriageAlerts({
    github, repoId: 'app', priorityLabels: PRIORITIES, handledLabels: [...HANDLED_LABELS, 'ready-for-agent'], state, now,
    raiseAttention: async (input) => { raised.push(input); },
    resolveAttention: async (key) => { resolved.push(key); },
  });
  return { raised, resolved, queried, run, issues };
}

test('p0 and p1 issues nobody queued are sent once; queued, paused, handed off, groomed, new and low-priority ones are not', async () => {
  const h = harness([
    issue(1, ['priority:p0', 'needs-triage']),
    issue(2, ['priority:p1', 'ready-for-human']),
    issue(3, ['priority:p1', 'ready-for-agent']),
    issue(4, ['priority:p1', 'needs-info']),
    issue(5, ['priority:p1', 'requires-grooming']),
    issue(6, ['priority:p2']),
    issue(7, ['priority:p1'], '2026-12-05T11:50:00Z'),
    issue(8, ['priority:p0', 'priority:p1']),
  ]);
  const state: TriageAlertsState = { notified: {} };
  const result = await h.run(state);
  assert.deepEqual(h.queried, ['priority:p0', 'priority:p1']);
  assert.deepEqual(result.raised, [1, 8], 'an issue handed to the user already waits on them');
  assert.equal(h.raised[0]!.key, triageAttentionKey('app', 1));
  assert.equal(h.raised[0]!.kind, 'decision');
  assert.match(h.raised[0]!.summary, /^app#1 is priority:p0 but nobody has queued it for an agent: Issue 1$/);
  assert.equal(h.raised[0]!.source.url, 'https://github.com/acme/app/issues/1');
  assert.equal(h.raised[0]!.source.task_key, undefined, 'a reply of "retry" must not try to resume a run');

  const again = await h.run(state, new Date('2026-12-05T12:15:00Z'));
  assert.deepEqual(again.raised, [], 'each issue is sent once, even after the user dismisses it');
});

test('items close once the issue is queued, closed or lowered, and a newly buried issue is sent', async () => {
  const h = harness([issue(1, ['priority:p0']), issue(2, ['priority:p1']), issue(9, ['priority:p1'], '2026-12-05T11:50:00Z')]);
  const state: TriageAlertsState = { notified: {} };
  await h.run(state);
  assert.deepEqual(Object.keys(state.notified).sort(), ['1', '2']);

  h.issues[0]!.labels!.push('ready-for-agent');
  h.issues.splice(1, 1);
  const later = await h.run(state, new Date('2026-12-05T12:30:00Z'));
  assert.deepEqual(later.raised, [9], 'past the grace period now');
  assert.deepEqual(later.resolved.sort(), [1, 2]);
  assert.deepEqual(h.resolved.sort(), [triageAttentionKey('app', 1), triageAttentionKey('app', 2)]);
  assert.deepEqual(Object.keys(state.notified), ['9']);
});

test('priority labels, no priorities and state files', async (t) => {
  assert.deepEqual(urgentPriorityLabels({ 'priority: low': 4, 'priority: urgent': 1, 'priority: high': 2, 'priority: medium': 3 }), ['priority: urgent', 'priority: high']);
  assert.deepEqual(urgentPriorityLabels(null), []);
  const none = await runTriageAlerts({
    github: { repository: 'x', listOpenIssuesWithLabel: async () => { throw new Error('should not query'); } },
    repoId: 'x', priorityLabels: null, handledLabels: [], state: { notified: {} },
    raiseAttention: async () => undefined, resolveAttention: async () => undefined,
  });
  assert.deepEqual(none, { raised: [], resolved: [] });

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'symphony-triage-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, '.symphony', 'triage-alerts.json');
  assert.deepEqual(await readTriageAlertsState(file), { notified: {} });
  await writeTriageAlertsState(file, { notified: { 4: 'x' } });
  assert.deepEqual(await readTriageAlertsState(file), { notified: { 4: 'x' } });
});

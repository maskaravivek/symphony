import test from 'node:test';
import assert from 'node:assert/strict';

import type { AttentionItem } from './attention.js';
import { reminderIssueNumber, resolveRemindersForClosedIssues, resolveRemindersForResumedIssue } from './closedIssues.js';

function item(id: string, patch: Omit<Partial<AttentionItem>, 'source'> & { source?: Partial<AttentionItem['source']> } = {}): AttentionItem {
  const { source, ...rest } = patch;
  return {
    id, key: `decision:${id}`, kind: 'decision', summary: 'Close #48 by hand', action: 'Close it', deadline: null,
    source: { type: 'agent', repo_id: 'taskdrop', ref: 'mangoappstudio/taskdrop#48', url: 'https://github.com/mangoappstudio/taskdrop/issues/48', ...source },
    status: 'open', first_seen: '2026-12-06T06:00:00.000Z', last_seen: '2026-12-06T06:00:00.000Z', count: 1,
    notified_at: null, resolved_at: null, resolution: null, ...rest,
  };
}

test('a reminder names its issue by task key, ref or URL, only for its own repository', () => {
  assert.equal(reminderIssueNumber(item('a'), 'taskdrop'), 48);
  assert.equal(reminderIssueNumber(item('b', { source: { task_key: 'taskdrop#47', ref: null, url: null } }), 'taskdrop'), 47);
  assert.equal(reminderIssueNumber(item('c', { source: { ref: '#12', url: null } }), 'taskdrop'), 12);
  assert.equal(reminderIssueNumber(item('d', { source: { ref: null, url: 'https://github.com/o/taskdrop/pull/9' } }), 'taskdrop'), 9);
  assert.equal(reminderIssueNumber(item('e'), 'ratelens'), null, 'another repository');
  assert.equal(reminderIssueNumber(item('f', { source: { task_key: 'taskdrop#loop:daily' } }), 'taskdrop'), null, 'a loop');
  assert.equal(reminderIssueNumber(item('g', { source: { type: 'system', repo_id: 'taskdrop' } }), 'taskdrop'), null);
  assert.equal(reminderIssueNumber(item('h', { kind: 'permission' }), 'taskdrop'), null, 'about the machine, not the issue');
  assert.equal(reminderIssueNumber(item('i', { key: 'decision:triage:taskdrop#48' }), 'taskdrop'), null, 'triage resolves itself');
  assert.equal(reminderIssueNumber(item('j', { status: 'resolved' }), 'taskdrop'), null);
});

test('reminders about closed issues are resolved, open and missing ones stay', async () => {
  const states: Record<number, string | null> = { 48: 'closed', 45: 'open', 50: null };
  const looked: number[] = [];
  const resolved: Array<[string, string]> = [];
  const result = await resolveRemindersForClosedIssues({
    items: [
      item('a'),
      item('b', { source: { ref: 'mangoappstudio/taskdrop#48', url: null } }),
      item('c', { source: { ref: 'mangoappstudio/taskdrop#45', url: null } }),
      item('d', { source: { ref: 'mangoappstudio/taskdrop#50', url: null } }),
    ],
    repoId: 'taskdrop',
    issueState: async (number) => { looked.push(number); return states[number] ?? null; },
    resolve: async (id, resolution) => { resolved.push([id, resolution]); },
  });
  assert.deepEqual(looked.sort(), [45, 48, 50], 'one lookup per issue');
  assert.deepEqual(result.resolved, ['a', 'b']);
  assert.deepEqual(resolved[0], ['a', 'the issue (#48) was closed']);
});

test('past the lookup budget, the next sweep starts where the last one stopped', async () => {
  const items = [1, 2, 3].map((n) => item(`r${n}`, { first_seen: `2026-12-0${n}T00:00:00.000Z`, source: { ref: `o/taskdrop#${n}`, url: null } }));
  const sweep = async (start: number) => resolveRemindersForClosedIssues({
    items, repoId: 'taskdrop', start, maxLookups: 2, issueState: async () => 'open', resolve: async () => {},
  });
  const first = await sweep(0);
  assert.deepEqual(first.checked, [1, 2]);
  const second = await sweep(first.next);
  assert.deepEqual(second.checked, [3, 1]);
});

test('when an answered issue resumes, the reminders raised before it are resolved', async () => {
  const resolved: string[] = [];
  const result = await resolveRemindersForResumedIssue({
    items: [
      item('runner', { kind: 'permission', source: { type: 'task', ref: 'mangoappstudio/taskdrop#48', url: null } }),
      item('shared', { kind: 'connection', count: 3 }),
      item('decision'),
      item('after', { last_seen: '2026-12-06T09:00:00.000Z' }),
      item('other', { source: { ref: 'mangoappstudio/taskdrop#45', url: null } }),
      item('triage', { key: 'decision:triage:taskdrop#48' }),
    ],
    repoId: 'taskdrop',
    issueNumber: 48,
    before: '2026-12-06T08:00:00.000Z',
    resolve: async (id) => { resolved.push(id); },
  });
  assert.deepEqual(result, ['runner', 'decision']);
  assert.deepEqual(resolved, result);
});

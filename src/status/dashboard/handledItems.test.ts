import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import type { AttentionItem } from '../dashboardTypes.js';
import { handledItemsFileFor, markHandled, readHandledItems, withoutHandled } from './handledItems.js';

const item = (partial: Partial<AttentionItem>): AttentionItem => ({
  id: 'x', reason: 'needs_info', level: 'warn', repo_id: 'mdedit', task_key: 'mdedit/7', title: 't', detail: null,
  issue_number: 7, issue_url: null, pr_number: null, pr_url: null, workspace_path: null, since: '2026-07-08T10:00:00.000Z', kind: 'question', ...partial,
});

test('a handled task leaves the inbox until it changes again or the entry expires', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'symphony-handled-'));
  const file = handledItemsFileFor(path.join(root, 'symphony.config.yml'));
  assert.equal(file, path.join(root, '.symphony', 'dashboard-handled.json'));
  assert.deepEqual(await readHandledItems(file), {});

  const acted = new Date('2026-07-08T11:00:00.000Z');
  await markHandled(file, 'mdedit/7', 30 * 60_000, acted);
  const handled = await readHandledItems(file, new Date('2026-07-08T11:05:00.000Z'));
  assert.deepEqual(Object.keys(handled), ['mdedit/7']);

  const items = [
    item({ id: 'answered' }),
    item({ id: 'asked-again', since: '2026-07-08T11:20:00.000Z' }),
    item({ id: 'other-task', task_key: 'mdedit/8' }),
    item({ id: 'stalled', kind: 'system', reason: 'stale_run' }),
    item({ id: 'store', kind: 'attention', reason: 'waiting_human' }),
  ];
  assert.deepEqual(withoutHandled(items, handled).map((entry) => entry.id), ['asked-again', 'other-task', 'stalled', 'store']);

  // Expired: a requeue that was never picked up shows again.
  assert.deepEqual(await readHandledItems(file, new Date('2026-07-08T11:31:00.000Z')), {});
  await fs.writeFile(file, 'not json');
  assert.deepEqual(await readHandledItems(file), {});
});

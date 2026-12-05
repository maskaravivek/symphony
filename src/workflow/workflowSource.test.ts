import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

import { loadServerConfigFromFile } from '../server/loadServerConfig.js';
import { enableWorkflowRefFetch, isWorkflowRef, readWorkflowText, registerWorkflowRef } from './workflowSource.js';

const exec = promisify(execFile);
const git = (cwd: string, ...args: string[]) => exec('git', args, { cwd });

test('a workflow with a ref is read as committed there, whatever the checkout has on disk or checked out', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'symphony-workflow-ref-'));
  t.after(async () => { enableWorkflowRefFetch(false); await fs.rm(root, { recursive: true, force: true }); });
  const remote = path.join(root, 'remote.git'), checkout = path.join(root, 'repo'), other = path.join(root, 'other');
  await git(root, 'init', '-q', '--bare', '-b', 'main', remote);
  await git(root, 'clone', '-q', remote, checkout);
  await git(checkout, 'config', 'user.email', 'test@example.com'); await git(checkout, 'config', 'user.name', 'Test');
  const file = path.join(checkout, 'WORKFLOW.md');
  await fs.writeFile(file, 'on main v1\n');
  await git(checkout, 'add', '.'); await git(checkout, 'commit', '-qm', 'v1'); await git(checkout, 'push', '-q', 'origin', 'HEAD:main');

  assert.equal(await readWorkflowText(file), 'on main v1\n');
  registerWorkflowRef(file, 'origin/main');
  t.after(() => registerWorkflowRef(file, null));

  // A local edit and another branch do not change what is read.
  await git(checkout, 'checkout', '-q', '-b', 'feature');
  await fs.writeFile(file, 'uncommitted edit\n');
  assert.equal(await readWorkflowText(file), 'on main v1\n');

  // A change merged on the remote is picked up once the orchestrator fetches.
  await git(root, 'clone', '-q', remote, other);
  await git(other, 'config', 'user.email', 'test@example.com'); await git(other, 'config', 'user.name', 'Test');
  await fs.writeFile(path.join(other, 'WORKFLOW.md'), 'on main v2\n');
  await git(other, 'commit', '-qam', 'v2'); await git(other, 'push', '-q', 'origin', 'HEAD:main');
  assert.equal(await readWorkflowText(file), 'on main v1\n');
  enableWorkflowRefFetch();
  assert.equal(await readWorkflowText(file), 'on main v2\n');
  assert.equal((await fs.readFile(file, 'utf8')), 'uncommitted edit\n', 'the working tree is left alone');

  // A ref that does not exist falls back to the file.
  registerWorkflowRef(file, 'origin/missing');
  assert.equal(await readWorkflowText(file), 'uncommitted edit\n');
});

test('workflow_ref is set for all repositories, can be overridden or switched off per repository, and is validated', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'symphony-workflow-ref-config-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'symphony.config.yml');
  await fs.writeFile(file, 'workflow_ref: origin/main\nrepos:\n  - id: a\n    workflow: a/WORKFLOW.md\n  - id: b\n    workflow: b/WORKFLOW.md\n    workflow_ref: origin/release\n  - id: c\n    workflow: c/WORKFLOW.md\n    workflow_ref: false\n');
  const config = await loadServerConfigFromFile(file);
  t.after(() => { for (const repo of config.repos) registerWorkflowRef(repo.workflow, null); });
  assert.deepEqual(config.repos.map((repo) => repo.workflow_ref ?? null), ['origin/main', 'origin/release', null]);
  await fs.writeFile(file, 'workflow_ref: "main; rm -rf"\nrepos: []\n');
  await assert.rejects(loadServerConfigFromFile(file), /workflow_ref/);
  assert.equal(isWorkflowRef('origin/main'), true);
  assert.equal(isWorkflowRef('main'), false);
  assert.equal(isWorkflowRef('origin/../x'), false);
});

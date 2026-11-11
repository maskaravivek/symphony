import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import test from 'node:test';

import { findProcessesWithEnv, isProcessAlive, killSessionProcesses, pidsWithEnvFromPs, SESSION_ENV } from './processTree.js';

test('pidsWithEnvFromPs matches the marker as a whole token only', () => {
  const output = [
    '  101 /bin/sleep 30 HOME=/x SYMPHONY_SESSION_ID=abc PATH=/bin',
    '  102 node app.js SYMPHONY_SESSION_ID=abcd',
    '  103 java -Dx=SYMPHONY_SESSION_ID=abc',
    '  104 bash -lc echo SYMPHONY_SESSION_ID=abc',
    'garbage line',
  ].join('\n');
  assert.deepEqual(pidsWithEnvFromPs(output, SESSION_ENV, 'abc'), [101, 104]);
  assert.deepEqual(pidsWithEnvFromPs(output, SESSION_ENV, 'zzz'), []);
});

test('killSessionProcesses finds and stops a reparented, backgrounded process by its session marker', async (t) => {
  const sessionId = `test-${process.pid}-${Date.now()}`;
  // A shell that backgrounds a long-lived node process and exits immediately: the child is reparented
  // to PID 1 and is in neither the shell's process group nor its descendants, exactly like an agent's
  // emulator or Gradle daemon. (macOS hides the environment of Apple platform binaries such as /bin/sleep
  // from ps, so the stray must be a third-party binary, as real strays are.)
  const node = JSON.stringify(process.execPath);
  const shell = spawn('sh', ['-c', `${node} -e "setTimeout(() => {}, 300000)" & echo $!`], { env: { ...process.env, [SESSION_ENV]: sessionId }, stdio: ['ignore', 'pipe', 'ignore'] });
  let out = '';
  shell.stdout.on('data', (chunk) => { out += chunk; });
  await new Promise<void>((resolve) => shell.on('exit', () => resolve()));
  const strayPid = Number(out.trim());
  t.after(() => { try { process.kill(strayPid, 'SIGKILL'); } catch { /* gone */ } });
  assert.ok(strayPid > 0);
  assert.equal(isProcessAlive(strayPid), true);

  // ps/proc may lag a moment behind spawn on a loaded machine.
  let found: number[] = [];
  for (let i = 0; i < 20 && !found.includes(strayPid); i += 1) {
    found = findProcessesWithEnv(SESSION_ENV, sessionId);
    if (!found.includes(strayPid)) await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.ok(found.includes(strayPid), `expected ${strayPid} in ${JSON.stringify(found)}`);
  assert.ok(!found.includes(process.pid));

  const result = await killSessionProcesses(sessionId, { graceMs: 2_000 });
  assert.ok(result.terminated.includes(strayPid));
  for (let i = 0; i < 20 && isProcessAlive(strayPid); i += 1) await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(isProcessAlive(strayPid), false);
  assert.deepEqual(findProcessesWithEnv(SESSION_ENV, sessionId), []);
});

test('findProcessesWithEnv ignores an empty marker', () => {
  assert.deepEqual(findProcessesWithEnv(SESSION_ENV, ''), []);
});

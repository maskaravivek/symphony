import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Finding and stopping every process an agent run left behind.
 *
 * Signalling the agent's process group is not enough: coding agents start commands in their
 * own process groups, background them, or run `setsid`, and anything they leave running (an
 * emulator, a Gradle daemon, a dev server) gets reparented to PID 1 the moment its shell exits.
 * Environment variables survive all of that, so each agent run is tagged with a unique
 * `SYMPHONY_SESSION_ID` and strays are found by that marker instead of by ancestry.
 *
 * Linux reads /proc/<pid>/environ. macOS uses `ps -E`, which shows the environment of every
 * process this user owns except Apple platform binaries (/bin/sleep, /usr/bin/tail, ...); the
 * processes that matter (java, qemu, node, codex, claude) are all visible.
 */

export const SESSION_ENV = 'SYMPHONY_SESSION_ID';

/** Parses `ps -axE -o pid=,command=` output (macOS/BSD): "  123 cmd arg ENV=a ENV2=b". */
export function pidsWithEnvFromPs(output: string, name: string, value: string): number[] {
  const needle = `${name}=${value}`;
  const pids: number[] = [];
  for (const line of output.split('\n')) {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (!match) continue;
    const rest = match[2]!;
    // The marker is a whole whitespace-delimited token; "SYMPHONY_SESSION_ID=abc" must not match "abcd".
    if (rest.split(/\s+/).includes(needle)) pids.push(Number(match[1]));
  }
  return pids;
}

function pidsWithEnvFromProc(name: string, value: string, procRoot = '/proc'): number[] {
  const needle = `${name}=${value}`;
  const pids: number[] = [];
  let entries: string[];
  try {
    entries = fs.readdirSync(procRoot);
  } catch {
    return pids;
  }
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const environ = fs.readFileSync(path.join(procRoot, entry, 'environ'), 'latin1');
      if (environ.split('\0').includes(needle)) pids.push(Number(entry));
    } catch {
      // Not ours, or gone.
    }
  }
  return pids;
}

/** Live processes (of this user) whose environment carries `name=value`, excluding this process. */
export function findProcessesWithEnv(name: string, value: string): number[] {
  if (!value) return [];
  let pids: number[];
  if (process.platform === 'linux') {
    pids = pidsWithEnvFromProc(name, value);
  } else {
    let output = '';
    try {
      output = execFileSync('ps', ['-axE', '-o', 'pid=,command='], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      return [];
    }
    pids = pidsWithEnvFromPs(output, name, value);
  }
  return pids.filter((pid) => pid !== process.pid && pid > 0);
}

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Sends `signal` to every pid, ignoring ones that are already gone. Returns the pids that were signalled. */
export function signalAll(pids: number[], signal: NodeJS.Signals): number[] {
  const sent: number[] = [];
  for (const pid of pids) {
    try {
      process.kill(pid, signal);
      sent.push(pid);
    } catch {
      // Already exited.
    }
  }
  return sent;
}

/**
 * Terminates every process tagged with `SESSION_ENV=sessionId`: SIGTERM, a grace period, then
 * SIGKILL for whatever is still alive. Returns what was signalled so callers can log it.
 */
export async function killSessionProcesses(sessionId: string, { graceMs = 5_000 }: { graceMs?: number } = {}): Promise<{ terminated: number[]; killed: number[] }> {
  const terminated = signalAll(findProcessesWithEnv(SESSION_ENV, sessionId), 'SIGTERM');
  if (terminated.length === 0) return { terminated, killed: [] };
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline && terminated.some(isProcessAlive)) {
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  const killed = signalAll(findProcessesWithEnv(SESSION_ENV, sessionId).filter(isProcessAlive), 'SIGKILL');
  return { terminated, killed };
}

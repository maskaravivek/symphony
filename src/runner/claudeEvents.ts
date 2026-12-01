import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Claude Code session IDs are UUIDs. Anything else is rejected because the ID is rendered into a shell command.
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CLAUDE_PRINT = /\bclaude\s+(?:-p|--print)\b/;

export function isClaudeSessionId(value: string | null | undefined): value is string {
  return typeof value === 'string' && SESSION_ID.test(value);
}

/** Reads the session ID from the `system`/`init` event of `claude -p --output-format stream-json`. */
export function extractClaudeSessionId(line: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  if (record.type !== 'system' || record.subtype !== 'init') return null;
  return isClaudeSessionId(record.session_id as string | undefined) ? (record.session_id as string) : null;
}

/**
 * Builds a resume command from a provider's `claude -p` command by adding `--resume` with the saved session ID.
 * Returns null when the command has no `claude -p`/`claude --print` invocation to extend.
 */
export function deriveClaudeResumeCommand(command: string): string | null {
  if (!CLAUDE_PRINT.test(command)) return null;
  return command.replace(CLAUDE_PRINT, (match) => `${match} --resume "{{ symphony.agent_thread_id }}"`);
}

/** Claude Code stores each session as `<config dir>/projects/<cwd with non-alphanumerics as dashes>/<id>.jsonl`. */
export function claudeSessionTranscriptPath(cwd: string, sessionId: string, env: NodeJS.ProcessEnv = process.env): string {
  const configDir = env.CLAUDE_CONFIG_DIR?.trim() || path.join(os.homedir(), '.claude');
  return path.join(configDir, 'projects', path.resolve(cwd).replace(/[^a-zA-Z0-9]/g, '-'), `${sessionId}.jsonl`);
}

/** Claude Code deletes old transcripts, so a saved ID can only be resumed while its file still exists. */
export async function claudeSessionExists(cwd: string, sessionId: string, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  if (!isClaudeSessionId(sessionId)) return false;
  // Claude records the real path of its working directory, so resolve symlinks (for example /tmp on macOS) first.
  const realCwd = await fs.realpath(cwd).catch(() => cwd);
  try {
    return (await fs.stat(claudeSessionTranscriptPath(realCwd, sessionId, env))).isFile();
  } catch {
    return false;
  }
}

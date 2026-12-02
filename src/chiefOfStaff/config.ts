import os from 'node:os';
import path from 'node:path';

import { SymphonyConfigError } from '../utils/errors.js';
import { expandHomeDir } from '../utils/fs.js';

export interface ChiefOfStaffConfig {
  enabled: boolean;
  /** A `claude -p … --output-format stream-json` invocation. Symphony adds `--resume` and feeds the prompt on stdin. */
  command: string;
  workspace: string;
  turn_timeout_ms: number;
  /** Start a new conversation after this long; NOTES.md carries what matters across sessions. */
  session_max_age_ms: number;
}

export const DEFAULT_CHIEF_OF_STAFF_COMMAND =
  'claude -p --model claude-haiku-5-5 --permission-mode bypassPermissions --output-format stream-json --verbose';

export function defaultChiefOfStaffConfig(): ChiefOfStaffConfig {
  return {
    enabled: true,
    command: DEFAULT_CHIEF_OF_STAFF_COMMAND,
    workspace: path.join(os.homedir(), '.symphony', 'chief-of-staff'),
    turn_timeout_ms: 30 * 60_000,
    session_max_age_ms: 7 * 24 * 60 * 60_000,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function normalizeChiefOfStaffConfig(raw: unknown, configPath: string): ChiefOfStaffConfig {
  const defaults = defaultChiefOfStaffConfig();
  if (raw === undefined || raw === null) return defaults;
  if (!isRecord(raw)) throw new SymphonyConfigError('chief_of_staff must be an object');
  const string = (key: string): string | null => {
    const value = raw[key];
    if (value === undefined || value === null) return null;
    if (typeof value !== 'string' || !value.trim()) throw new SymphonyConfigError(`chief_of_staff.${key} must be a non-empty string`);
    return value.trim();
  };
  const positive = (key: string): number | null => {
    const value = raw[key];
    if (value === undefined || value === null) return null;
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) throw new SymphonyConfigError(`chief_of_staff.${key} must be a positive number`);
    return value;
  };
  if (raw.enabled !== undefined && typeof raw.enabled !== 'boolean') throw new SymphonyConfigError('chief_of_staff.enabled must be a boolean');
  const command = string('command') ?? defaults.command;
  if (!/\bclaude\s+(?:-p|--print)\b/.test(command) || !/--output-format\s+stream-json\b/.test(command)) {
    throw new SymphonyConfigError('chief_of_staff.command must run `claude -p` with `--output-format stream-json`');
  }
  const workspace = string('workspace');
  return {
    enabled: (raw.enabled as boolean | undefined) ?? true,
    command,
    workspace: workspace ? path.resolve(path.dirname(configPath), expandHomeDir(workspace)) : defaults.workspace,
    turn_timeout_ms: positive('turn_timeout_ms') ?? defaults.turn_timeout_ms,
    session_max_age_ms: positive('session_max_age_ms') ?? defaults.session_max_age_ms,
  };
}

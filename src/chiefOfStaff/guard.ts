import os from 'node:os';
import path from 'node:path';

/**
 * A Claude Code PreToolUse hook for the chief of staff. It runs with full permissions on the user's Mac,
 * so this only blocks a short list of catastrophic or credential-leaking actions. Everything else is allowed.
 */
export interface GuardInput {
  tool_name?: string;
  tool_input?: Record<string, unknown>;
}

export interface GuardDecision {
  block: boolean;
  reason?: string;
}

const allow: GuardDecision = { block: false };
const block = (reason: string): GuardDecision => ({ block: true, reason });

function expand(target: string, home: string): string {
  const unquoted = target.replace(/^['"]|['"]$/g, '');
  const withHome = unquoted.replace(/^~(?=$|\/)/, home).replace(/^\$\{?HOME\}?(?=$|\/)/, home);
  return path.resolve(withHome.replace(/\/\*$/, '') || '/');
}

/** Extra folders to protect (the repository checkouts), passed to the hook by the bridge. */
export const PROTECTED_PATHS_ENV = 'SYMPHONY_COS_PROTECTED_PATHS';
const envProtected = () => (process.env[PROTECTED_PATHS_ENV] ?? '').split(':').filter(Boolean);

/**
 * Paths whose loss would be catastrophic: the filesystem root, the home folder, its top-level folders, the
 * folders directly inside Documents and Desktop (project roots), and the repository checkouts.
 */
function protectedTree(target: string, home: string, extra: string[]): boolean {
  const resolved = expand(target, home);
  if (resolved === '/' || home === resolved || home.startsWith(`${resolved}/`)) return true;
  if (extra.some((dir) => dir === resolved || dir.startsWith(`${resolved}/`))) return true;
  const parent = path.dirname(resolved);
  if (parent === path.join(home, 'Documents') || parent === path.join(home, 'Desktop')) return true;
  const relative = path.relative(home, resolved);
  if (!relative.startsWith('..') && !relative.includes('/') && relative !== '') {
    return ['Documents', 'Desktop', 'Library', 'Downloads', 'Pictures', 'Movies', 'Music', '.ssh', '.config', '.claude', '.symphony', '.codex', '.gnupg']
      .includes(relative) || relative.endsWith('.nosync');
  }
  return false;
}

/** Files the agent must never read or change: SSH keys, Symphony's Telegram token and state, keychains. */
function secretPath(target: string, home: string): string | null {
  const resolved = expand(target, home);
  if (resolved.startsWith(path.join(home, '.ssh') + '/') && !/\.pub$|known_hosts|config$/.test(resolved)) return 'SSH private keys';
  if (resolved.startsWith(path.join(home, '.config', 'symphony') + '/') || resolved === path.join(home, '.config', 'symphony')) {
    return "Symphony's Telegram token and bridge state";
  }
  if (/\/Library\/Keychains(\/|$)/.test(resolved)) return 'keychains';
  if (/(^|\/)(taskdrop-upload-token|telegram-token)$/.test(resolved)) return 'Symphony upload and bot tokens';
  return null;
}

function splitCommands(command: string): string[] {
  return command.split(/&&|\|\||;|\||\n|\$\(|`/).map((part) => part.trim()).filter(Boolean);
}

function tokens(segment: string): string[] {
  return segment.match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
}

export function checkBashCommand(command: string, home = os.homedir(), extra: string[] = envProtected()): GuardDecision {
  for (const segment of splitCommands(command)) {
    const all = tokens(segment);
    // Skip leading environment assignments (FOO=bar cmd …); later name=value words are real arguments.
    let start = 0;
    while (start < all.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(all[start]!)) start += 1;
    const words = all.slice(start);
    const [program, ...args] = words.map((word) => word.replace(/^['"]|['"]$/g, ''));
    if (!program) continue;
    const name = path.basename(program);

    if (name === 'sudo') return block('sudo needs a password and cannot run unattended. Ask the user to run it themselves.');
    if (name === 'rm' && args.some((arg) => /^-[a-zA-Z]*[rR]/.test(arg) || arg === '--recursive')) {
      const targets = args.filter((arg) => !arg.startsWith('-'));
      const hit = targets.find((target) => protectedTree(target, home, extra));
      if (hit) return block(`Refusing to recursively delete ${hit}: it is the root, the home folder, a top-level folder or a repository checkout (or contains one).`);
    }
    if (['diskutil', 'mkfs', 'newfs_apfs', 'newfs_hfs'].includes(name) && args.some((arg) => /erase|partition|reformat|zero/i.test(arg) || name !== 'diskutil')) {
      return block('Disk erase and format commands are blocked.');
    }
    if (name === 'dd' && args.some((arg) => /^of=\/dev\//.test(arg))) return block('Writing raw devices with dd is blocked.');
    if (name === 'security' && args.some((arg) => /^(find-generic-password|find-internet-password|dump-keychain|delete-keychain|delete-generic-password|delete-internet-password|export)$/.test(arg))) {
      return block('Reading or deleting keychain secrets is blocked.');
    }
    if (name === 'git' && args.includes('push')) {
      const force = args.some((arg) => arg === '--force' || arg === '-f' || /^\+/.test(arg) || arg === '--mirror' || arg === '--delete' || arg === '-d');
      const leased = args.some((arg) => arg.startsWith('--force-with-lease'));
      const protectedRef = args.some((arg) => /(^|:|\+)(refs\/heads\/)?(main|master)$/.test(arg));
      if ((force || leased) && protectedRef) return block('Force-pushing to or deleting main/master is blocked.');
      if (args.includes('--mirror')) return block('git push --mirror is blocked.');
    }
    if (name === 'gh' && args[0] === 'repo' && args[1] === 'delete') return block('Deleting GitHub repositories is blocked.');
    if (name === 'gh' && args[0] === 'api' && args.some((arg) => /^(-X|--method)$/.test(arg)) && args.some((arg) => /^DELETE$/i.test(arg)) &&
        args.some((arg) => /^\/?repos\/[^/]+\/[^/]+\/?$/.test(arg))) return block('Deleting GitHub repositories is blocked.');
    for (const arg of args) {
      const secret = secretPath(arg, home);
      if (secret) return block(`Access to ${secret} is blocked.`);
    }
  }
  return allow;
}

export function guardDecision(input: GuardInput, home = os.homedir(), extra: string[] = envProtected()): GuardDecision {
  const toolInput = input.tool_input ?? {};
  if (input.tool_name === 'Bash' && typeof toolInput.command === 'string') return checkBashCommand(toolInput.command, home, extra);
  for (const key of ['file_path', 'path', 'notebook_path']) {
    const value = toolInput[key];
    if (typeof value === 'string') {
      const secret = secretPath(value, home);
      if (secret) return block(`Access to ${secret} is blocked.`);
    }
  }
  return allow;
}

/** Entry point for `symphony cos-guard`: Claude Code passes the tool call on stdin; exit code 2 blocks it. */
export async function runGuardHook(): Promise<void> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  let input: GuardInput;
  try {
    input = JSON.parse(Buffer.concat(chunks).toString('utf8')) as GuardInput;
  } catch {
    return; // Not a tool call we understand; let Claude Code decide.
  }
  const decision = guardDecision(input);
  if (decision.block) {
    process.stderr.write(`Blocked by Symphony's chief-of-staff guard: ${decision.reason}\n`);
    process.exitCode = 2;
  }
}

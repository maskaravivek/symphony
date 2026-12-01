import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import { runAgent, type AgentRunResult } from '../runner/agentRunner.js';
import { claudeSessionExists, extractClaudeSessionId, isClaudeSessionId } from '../runner/claudeEvents.js';
import type { ChiefOfStaffConfig } from './config.js';
import { drainOutbox, type OutboxItem } from './outbox.js';
import { turnsDirectory } from './workspace.js';

/** One Telegram message waiting for (or being handled by) the chief of staff. */
export interface ChiefOfStaffMessage {
  update_id: number;
  message_id: number;
  text: string;
  reply_to_text?: string;
  attachments: string[];
  received_at: string;
}

export interface ChiefOfStaffState {
  session_id: string | null;
  session_started_at: string | null;
  queue: ChiefOfStaffMessage[];
  /** Messages handed to the running turn. Still set after a crash, so the next start retries them. */
  in_flight: ChiefOfStaffMessage[] | null;
  interrupted: boolean;
  recent_updates: number[];
  last_turn: { started_at: string; finished_at: string | null; outcome: string | null } | null;
}

export interface ChiefOfStaffTelegram {
  send(text: string): Promise<number>;
  sendFile?(filePath: string, caption?: string): Promise<number>;
  react?(messageId: number, emoji?: string): Promise<void>;
}

export interface ChiefOfStaffOptions {
  config: ChiefOfStaffConfig;
  stateDir: string;
  telegram: ChiefOfStaffTelegram;
  /** Called with every Telegram message ID sent on the chief of staff's behalf, so replies route back to it. */
  onSent(messageIds: number[]): Promise<void>;
  env?: Record<string, string>;
  timeZone?: string;
  now?: () => Date;
  log?: (message: string) => void;
}

const TELEGRAM_LIMIT = 4000;
const MAX_REPLY_PARTS = 4;

export function emptyChiefOfStaffState(): ChiefOfStaffState {
  return { session_id: null, session_started_at: null, queue: [], in_flight: null, interrupted: false, recent_updates: [], last_turn: null };
}

export async function loadChiefOfStaffState(file: string): Promise<ChiefOfStaffState> {
  try {
    const state = { ...emptyChiefOfStaffState(), ...JSON.parse(await fs.readFile(file, 'utf8')) as Partial<ChiefOfStaffState> };
    if (!Array.isArray(state.queue) || (state.in_flight !== null && !Array.isArray(state.in_flight)) || !Array.isArray(state.recent_updates)) {
      throw new Error('Invalid chief of staff state');
    }
    if (state.session_id !== null && !isClaudeSessionId(state.session_id)) state.session_id = null;
    return state;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return emptyChiefOfStaffState();
    throw error;
  }
}

/** Splits a reply into Telegram-sized parts, preferring paragraph and line breaks. */
export function splitForTelegram(text: string, limit = TELEGRAM_LIMIT, maxParts = MAX_REPLY_PARTS): string[] {
  const parts: string[] = [];
  let rest = text.trim();
  while (rest.length > limit && parts.length < maxParts - 1) {
    const window = rest.slice(0, limit);
    const cut = Math.max(window.lastIndexOf('\n\n'), window.lastIndexOf('\n'), window.lastIndexOf('. ') + 1);
    const at = cut > limit / 2 ? cut : limit;
    parts.push(rest.slice(0, at).trim());
    rest = rest.slice(at).trim();
  }
  if (rest.length > limit) rest = `${rest.slice(0, limit - 40).trim()}\n\n[Reply truncated; ask for the rest.]`;
  if (rest) parts.push(rest);
  return parts;
}

/** Adds `--resume <id>` after the `claude -p` invocation and feeds the prompt file on stdin. */
export function chiefOfStaffCommand(command: string, sessionId: string | null): string {
  if (sessionId && !isClaudeSessionId(sessionId)) throw new Error('Invalid Claude session ID');
  const base = sessionId ? command.replace(/\bclaude\s+(?:-p|--print)\b/, (match) => `${match} --resume ${sessionId}`) : command;
  return `${base} < "$SYMPHONY_PROMPT_PATH"`;
}

export function formatTurnPrompt(messages: ChiefOfStaffMessage[], options: { now: Date; timeZone: string; interrupted: boolean; newSession: boolean }): string {
  const when = (iso: string) => new Intl.DateTimeFormat('en-CA', {
    timeZone: options.timeZone, dateStyle: 'medium', timeStyle: 'short',
  }).format(new Date(iso));
  const header = [
    `# New Telegram message${messages.length === 1 ? '' : 's'} from the user`,
    `Now: ${when(options.now.toISOString())} (${options.timeZone})`,
    options.newSession ? 'This is the start of a new conversation. Read NOTES.md before acting.' : null,
    options.interrupted
      ? 'Note: your previous turn handling these messages was interrupted (Symphony restarted or the turn was cut off). Check what already happened before redoing anything.'
      : null,
  ].filter(Boolean).join('\n');
  const body = messages.map((message, index) => [
    `## Message ${index + 1} · ${when(message.received_at)}`,
    message.reply_to_text ? `In reply to your earlier message:\n> ${message.reply_to_text.slice(0, 1500).replace(/\n/g, '\n> ')}` : null,
    message.text || '(no text)',
    message.attachments.length ? `Attachments (local files):\n${message.attachments.map((file) => `- ${file}`).join('\n')}` : null,
  ].filter(Boolean).join('\n\n')).join('\n\n');
  return `${header}\n\n${body}\n`;
}

/** Reads the final `result` event from `claude -p --output-format stream-json`. */
export function extractResult(line: string): { text: string; isError: boolean } | null {
  try {
    const event = JSON.parse(line) as { type?: string; result?: unknown; is_error?: unknown; subtype?: unknown };
    if (event.type !== 'result') return null;
    return { text: typeof event.result === 'string' ? event.result : '', isError: event.is_error === true || (typeof event.subtype === 'string' && event.subtype !== 'success') };
  } catch {
    return null;
  }
}

/**
 * The chief of staff: one ongoing Claude conversation that handles every Telegram message without other
 * routing. Turns run one at a time, in the background of the bridge's polling loop. New messages that arrive
 * during a turn are queued and handled together in the next turn.
 */
export class ChiefOfStaff {
  private running: { agent: AgentRunResult | null; reason: string | null; done: Promise<void> } | null = null;
  private readonly statePath: string;

  constructor(private options: ChiefOfStaffOptions, readonly state: ChiefOfStaffState) {
    this.statePath = path.join(options.stateDir, 'chief-of-staff.json');
  }

  static async open(options: ChiefOfStaffOptions): Promise<ChiefOfStaff> {
    const state = await loadChiefOfStaffState(path.join(options.stateDir, 'chief-of-staff.json'));
    if (state.in_flight?.length) {
      // A turn was cut off by a restart. Retry it first, flagged so the agent checks what already happened.
      state.queue = [...state.in_flight, ...state.queue.filter((message) => !state.in_flight!.some((m) => m.update_id === message.update_id))];
      state.in_flight = null;
      state.interrupted = true;
    }
    const cos = new ChiefOfStaff(options, state);
    await cos.persist();
    return cos;
  }

  private now(): Date {
    return this.options.now?.() ?? new Date();
  }

  async persist(): Promise<void> {
    await fs.mkdir(path.dirname(this.statePath), { recursive: true, mode: 0o700 });
    const temporary = `${this.statePath}.${randomUUID()}.tmp`;
    try {
      await fs.writeFile(temporary, JSON.stringify(this.state), { mode: 0o600 });
      await fs.rename(temporary, this.statePath);
    } finally {
      await fs.rm(temporary, { force: true });
    }
  }

  get busy(): boolean {
    return this.running !== null;
  }

  /** Queues a message. Returns false when this Telegram update was already queued or handled. */
  async enqueue(message: ChiefOfStaffMessage): Promise<boolean> {
    const known = this.state.recent_updates.includes(message.update_id) ||
      this.state.queue.some((m) => m.update_id === message.update_id) ||
      Boolean(this.state.in_flight?.some((m) => m.update_id === message.update_id));
    if (known) return false;
    this.state.queue.push(message);
    this.state.recent_updates = [...this.state.recent_updates, message.update_id].slice(-500);
    await this.persist();
    await this.options.telegram.react?.(message.message_id, '👀').catch(() => {});
    return true;
  }

  /** Sends queued outbox items, then starts a turn if one is waiting. Call this every bridge cycle. */
  async pump(): Promise<void> {
    await this.flushOutbox();
    if (!this.running && this.state.queue.length) this.startTurn();
  }

  async flushOutbox(): Promise<void> {
    const sent = await drainOutbox(this.options.stateDir, (item) => this.deliver(item));
    if (sent.length) await this.options.onSent(sent);
  }

  private async deliver(item: OutboxItem): Promise<number[]> {
    if (item.file && this.options.telegram.sendFile) return [await this.options.telegram.sendFile(item.file, item.text)];
    const ids: number[] = [];
    for (const part of splitForTelegram(item.text ?? (item.file ? `(File ${path.basename(item.file)} could not be attached.)` : ''))) {
      ids.push(await this.options.telegram.send(part));
    }
    return ids;
  }

  private startTurn(): void {
    const messages = this.state.queue.splice(0);
    this.state.in_flight = messages;
    const holder: { agent: AgentRunResult | null; reason: string | null; done: Promise<void> } = { agent: null, reason: null, done: Promise.resolve() };
    this.running = holder;
    holder.done = this.runTurn(messages, holder)
      .catch((error) => {
        this.options.log?.(`Chief of staff turn failed: ${error instanceof Error ? error.message : String(error)}`);
      })
      .finally(() => {
        this.running = null;
      });
  }

  private async runTurn(messages: ChiefOfStaffMessage[], holder: { agent: AgentRunResult | null; reason: string | null }): Promise<void> {
    const { config } = this.options;
    const now = this.now();
    const interrupted = this.state.interrupted;
    this.state.interrupted = false;
    let sessionId = this.state.session_id;
    const age = this.state.session_started_at ? now.getTime() - Date.parse(this.state.session_started_at) : 0;
    if (sessionId && (age > config.session_max_age_ms || !(await claudeSessionExists(config.workspace, sessionId, this.options.env ?? process.env)))) {
      sessionId = null;
    }
    const turnDir = path.join(turnsDirectory(config.workspace), `${now.toISOString().replace(/[:.]/g, '-')}-${messages[0]!.update_id}`);
    await fs.mkdir(turnDir, { recursive: true, mode: 0o700 });
    const promptPath = path.join(turnDir, 'prompt.md');
    await fs.writeFile(promptPath, formatTurnPrompt(messages, {
      now, timeZone: this.options.timeZone ?? 'America/Toronto', interrupted, newSession: !sessionId,
    }), { mode: 0o600 });
    this.state.last_turn = { started_at: now.toISOString(), finished_at: null, outcome: null };
    await this.persist();

    let result: { text: string; isError: boolean } | null = null;
    let observedSession: string | null = null;
    const agent = runAgent({
      command: chiefOfStaffCommand(config.command, sessionId),
      cwd: config.workspace,
      env: {
        ...this.options.env,
        PATH: `${path.join(config.workspace, 'bin')}:${this.options.env?.PATH ?? process.env.PATH ?? ''}`,
        SYMPHONY_PROMPT_PATH: promptPath,
        SYMPHONY_CHIEF_OF_STAFF: '1',
        SYMPHONY_TELEGRAM_STATE_DIR: this.options.stateDir,
      },
      turnTimeoutMs: config.turn_timeout_ms,
      stdoutPath: path.join(turnDir, 'stdout.jsonl'),
      stderrPath: path.join(turnDir, 'stderr.log'),
      logFields: { event: 'chief_of_staff_turn' },
      onStdoutLine: (line) => {
        observedSession ??= extractClaudeSessionId(line);
        result = extractResult(line) ?? result;
      },
    });
    holder.agent = agent;
    // A /stop or shutdown that arrived while the turn was still being prepared.
    if (holder.reason) void agent.cancel(holder.reason === 'shutdown' ? 'bridge shutting down' : 'stopped by user');
    const exit = await agent.exit.catch(() => ({ code: null, signal: null }));
    const finished = result as { text: string; isError: boolean } | null;

    if (holder.reason === 'shutdown') {
      // Keep the messages in flight: the next bridge start retries them (flagged as interrupted).
      this.state.last_turn = { ...this.state.last_turn!, finished_at: new Date().toISOString(), outcome: 'interrupted' };
      await this.persist();
      return;
    }

    if (observedSession) {
      if (observedSession !== this.state.session_id) this.state.session_started_at = now.toISOString();
      this.state.session_id = observedSession;
    }
    this.state.in_flight = null;
    let outcome: string;
    let reply: string;
    if (holder.reason === 'stopped') {
      outcome = 'stopped';
      reply = 'Stopped. Anything already done (issues, jobs, commands) stays done; reply if you want me to undo something.';
    } else if (finished && !finished.isError && (exit.code === 0 || exit.code === null)) {
      outcome = 'completed';
      reply = finished.text.trim() || 'Done.';
    } else {
      outcome = 'failed';
      const detail = finished?.text.trim() || (exit.signal ? `ended by ${exit.signal}` : `exit code ${exit.code}`);
      reply = `I couldn't finish that (${detail.slice(0, 300)}). Your message wasn't retried; reply to try again.`;
    }
    this.state.last_turn = { ...this.state.last_turn!, finished_at: new Date().toISOString(), outcome };
    await this.persist();
    // Progress updates written during the turn go out before the final reply.
    await this.flushOutbox().catch(() => {});
    const ids: number[] = [];
    for (const part of splitForTelegram(reply)) ids.push(await this.options.telegram.send(part));
    await this.options.onSent(ids);
  }

  /** Stops the current turn. Returns false when nothing was running. */
  async stop(reason: 'stopped' | 'shutdown' = 'stopped'): Promise<boolean> {
    const running = this.running;
    if (!running) return false;
    running.reason = reason;
    if (running.agent) await running.agent.cancel(reason === 'shutdown' ? 'bridge shutting down' : 'stopped by user');
    await running.done;
    return true;
  }

  /** Starts a fresh conversation on the next turn. NOTES.md carries what matters. */
  async reset(): Promise<void> {
    this.state.session_id = null;
    this.state.session_started_at = null;
    await this.persist();
  }

  describe(): string {
    const lines = [
      this.running ? 'Chief of staff: working on a turn.' : 'Chief of staff: idle.',
      `Queued messages: ${this.state.queue.length}`,
      this.state.session_started_at
        ? `Conversation started ${new Date(this.state.session_started_at).toISOString().slice(0, 16).replace('T', ' ')} UTC`
        : 'Conversation: none yet (next message starts one).',
    ];
    if (this.state.last_turn) lines.push(`Last turn: ${this.state.last_turn.outcome ?? 'running'} (started ${this.state.last_turn.started_at.slice(0, 16).replace('T', ' ')} UTC)`);
    lines.push('Commands: /stop ends the current turn, /cos reset starts a new conversation.');
    return lines.join('\n');
  }
}

import { requiredAction, short, repoFor, taskActivities, recordActivity, formatBrief, localSchedule, type ActivityBatch, type NotificationState, type NotificationOptions } from './notifications.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import type { RunState } from '../status/runState.js';
import { resolveIntake, type IntakeRepository } from './intakeRouting.js';
import { messageImage, MAX_IMAGE_BYTES, TelegramMediaError, type TelegramImage, type DownloadedImage } from './media.js';
import { MAX_DOWNLOAD_BYTES, type TelegramApi, type TelegramUpdate } from './api.js';
import type { ChiefOfStaffMessage } from '../chiefOfStaff/runner.js';
import { isJobId } from '../jobs/jobs.js';
import { formatAttentionMessage, listAttention, markAttentionNotified, readAttention, resolveAttention, type AttentionItem } from '../attention/attention.js';

const ATTENTION_TARGET_PREFIX = '$attention:';
/** An open item is sent again once a day until it is handled. */
export const ATTENTION_REMINDER_MS = 24 * 60 * 60 * 1000;

export interface BridgeTask {
  key: string;
  state: RunState;
  lastMessage: string;
  automaticMerge?: boolean;
}

export interface IntakeIssue { number: number; title: string; url: string }
interface IntakeRecord {
  repoId: string;
  marker: string;
  since: string;
  issue?: IntakeIssue;
  stage?: 'prepared' | 'posting';
  images?: string;
}

export interface BridgeBackend {
  repositories?(): Promise<IntakeRepository[]>;
  findIntake?(repoId: string, marker: string, since: string): Promise<IntakeIssue | null>;
  createIntake?(repoId: string, text: string, marker: string, images?: string): Promise<IntakeIssue>;
  storeImage?(repoId: string, key: string, image: DownloadedImage): Promise<string>;
  capturedComment?(repoId: string, number: number, marker: string, text: string): Promise<number>;
  tasks(): Promise<BridgeTask[]>;
  awaitingHuman?(task: BridgeTask): Promise<boolean>;
  activity?(cursors: Record<string, number>): Promise<ActivityBatch[]>;
  storageAlerts?(): Promise<Array<{ key: string; blocked: boolean; minimum_free_gib: number }>>;
  chiefOfStaffRepos?(): Promise<import('../chiefOfStaff/workspace.js').ChiefOfStaffRepo[]>;
  // Must be idempotent by marker. Never pass arbitrary Telegram text to a shell.
  comment(task: BridgeTask, marker: string, text: string): Promise<number>;
  /** Closes a GitHub issue as completed. False when it does not exist or is not an open issue. */
  closeIssue?(repoId: string, number: number): Promise<boolean>;
  /** Labels an open issue so the orchestrator picks it up. False when it is closed, missing or excluded by its labels. */
  queueIssue?(repoId: string, number: number): Promise<boolean>;
  /** Asks the orchestrator to run a scheduled loop now, once. Returns a sentence saying what happened. */
  runLoopNow?(repoId: string, loopId: string): Promise<{ ok: boolean; message: string }>;
  // Recheck GitHub state and labels before changing lifecycle labels.
  resume(task: BridgeTask, options?: { approvePlan?: boolean; handoff?: boolean }): Promise<boolean>;
}

interface Target { key: string; session: string | null; question: boolean; handoff?: boolean }

/** Messages that match no task go to the chief of staff (see src/chiefOfStaff). */
export interface ChiefOfStaffRoute {
  inbox: string;
  enqueue(message: ChiefOfStaffMessage): Promise<boolean>;
  stop(): Promise<boolean>;
  reset(): Promise<void>;
  describe(): string;
}

export const CHIEF_OF_STAFF_KEY = '$cos';
const chiefOfStaffTarget = (): Target => ({ key: CHIEF_OF_STAFF_KEY, session: null, question: false });
interface MediaGroup {
  updateId: number;
  text: string;
  replyId?: number;
  replyText?: string;
  messageIds: number[];
  images: TelegramImage[];
  updatedAt: number;
  target?: Target;
}
export interface BridgeState {
  notifications?: NotificationState;
  mediaGroups?: Record<string, MediaGroup>;
  intakes?: Record<string, IntakeRecord>;
  offset: number;
  seen: Record<string, string>;
  messages: Record<string, Target>;
  pending: Record<string, { commentId: number }>;
}

export async function loadBridgeState(file: string): Promise<BridgeState> {
  try {
    const state = JSON.parse(await fs.readFile(file, 'utf8')) as BridgeState;
    if (!Number.isSafeInteger(state.offset) || !state.seen || !state.messages || !state.pending) {
      throw new Error('Invalid Telegram bridge state');
    }
    if (state.notifications !== undefined && (!state.notifications || typeof state.notifications !== 'object'
      || !state.notifications.cursors || Array.isArray(state.notifications.cursors) || !state.notifications.pending || Array.isArray(state.notifications.pending) || typeof state.notifications.lastBriefDate !== 'string'
      || (state.notifications.observed !== undefined && (!state.notifications.observed || Array.isArray(state.notifications.observed)
        || Object.values(state.notifications.observed).some(value => typeof value !== 'string' || !Number.isFinite(Date.parse(value)))))
      || !/^\d{4}-\d{2}-\d{2}$/.test(state.notifications.lastBriefDate)
      || Object.values(state.notifications.cursors).some(cursor => !Number.isSafeInteger(cursor) || cursor < 0)
      || Object.values(state.notifications.pending).some(activity => !activity || typeof activity.repo !== 'string' || typeof activity.key !== 'string'
        || !['completed','merged','failed','cancelled','paused','followup','notice','retrying','loop_completed','loop_failed','loop_paused','loop_retrying'].includes(activity.kind)
        || (activity.url !== undefined && typeof activity.url !== 'string')))) throw new Error('Invalid Telegram notification state');
    if (state.intakes !== undefined && (!state.intakes || Array.isArray(state.intakes) || typeof state.intakes !== 'object' ||
        Object.values(state.intakes).some(record => !record || typeof record.repoId !== 'string' ||
          (record.stage !== undefined && !['prepared', 'posting'].includes(record.stage)) ||
          (record.images !== undefined && typeof record.images !== 'string') ||
          !/^<!-- symphony-intake:[a-f0-9]{64} -->$/.test(record.marker) || !Number.isFinite(Date.parse(record.since)) ||
          (record.issue !== undefined && (!record.issue || !Number.isSafeInteger(record.issue.number) ||
            record.issue.number <= 0 || typeof record.issue.title !== 'string' || typeof record.issue.url !== 'string'))))) {
      throw new Error('Invalid Telegram intake state');
    }
    if (state.mediaGroups !== undefined && (!state.mediaGroups || Array.isArray(state.mediaGroups) || typeof state.mediaGroups !== 'object' ||
        Object.values(state.mediaGroups).some(group => !group || !Number.isSafeInteger(group.updateId) ||
          typeof group.text !== 'string' || !Array.isArray(group.messageIds) || !group.messageIds.every(Number.isSafeInteger) ||
          !Number.isFinite(group.updatedAt) || !Array.isArray(group.images) || group.images.length > 10 ||
          group.images.some(image => !image || typeof image.file_id !== 'string' || typeof image.file_unique_id !== 'string') ||
          (group.replyId !== undefined && !Number.isSafeInteger(group.replyId)) ||
          (group.target !== undefined && (!group.target || typeof group.target.key !== 'string' || typeof group.target.question !== 'boolean'))))) {
      throw new Error('Invalid Telegram media state');
    }
    return state;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    return { offset: 0, seen: {}, messages: {}, pending: {} };
  }
}

export async function saveBridgeState(file: string, state: BridgeState): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, JSON.stringify(state), { mode: 0o600 });
    await fs.rename(temporary, file);
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

function busy(task: BridgeTask): boolean {
  return ['preparing', 'agent-running', 'finalizing', 'retry-wait'].includes(task.state.status);
}

export class TelegramBridge {
  constructor(
    private api: TelegramApi,
    private backend: BridgeBackend,
    readonly state: BridgeState,
    private authorized: { chatId: number; userId: number },
    private persist: () => Promise<void>,
    private namespace = 'telegram',
    private notifications: NotificationOptions = {},
    private chiefOfStaff?: ChiefOfStaffRoute,
    /** Shared "needs your attention" store (see src/attention). */
    private attentionDir?: string,
  ) {
    if (!Number.isInteger(notifications.hour ?? 9) || (notifications.hour ?? 9) < 0 || (notifications.hour ?? 9) > 23) throw new Error('Daily brief hour must be between 0 and 23');
    localSchedule(new Date(), notifications.timeZone); // Validate configuration before the polling loop starts.
  }

  /** Remembers messages sent on the chief of staff's behalf so replies to them route back to it. */
  async rememberChiefOfStaffMessages(messageIds: number[]): Promise<void> {
    for (const id of messageIds) this.state.messages[String(id)] = chiefOfStaffTarget();
    if (messageIds.length) await this.persist();
  }

  private async taskMessage(task: BridgeTask, text: string, question = false, handoff?: boolean): Promise<void> {
    const url = isJobId(task.state.loop_id) ? '' : task.state.issue_url ?? '';
    const id = await this.api.send(`${short(task.key, 80)}: ${short(task.state.issue_title ?? task.state.issue_identifier, 100)}\n${url}\n\n${text}`);
    this.state.messages[String(id)] = { key: task.key, session: task.state.session_id, question, ...(handoff ? { handoff } : {}) };
  }

  async notify(): Promise<void> {
    await this.flushMediaGroups();
    const schedule = localSchedule(this.notifications.now?.() ?? new Date(), this.notifications.timeZone);
    const previousDay = new Date(`${schedule.date}T12:00:00Z`); previousDay.setUTCDate(previousDay.getUTCDate()-1);
    const initializing = !this.state.notifications;
    const notificationState = this.state.notifications ??= { cursors:{}, pending:{}, observed:{}, startedAt:(this.notifications.now?.() ?? new Date()).toISOString(),
      lastBriefDate:schedule.hour >= (this.notifications.hour ?? 9) ? schedule.date : previousDay.toISOString().slice(0,10) };
    const observed = notificationState.observed ??= {};
    const storage = await this.backend.storageAlerts?.() ?? [];
    const newlyBlocked = storage.filter(alert => alert.blocked && this.state.seen[`$storage:${alert.key}`] !== `${alert.blocked}:${alert.minimum_free_gib}`);
    if (newlyBlocked.length) await this.api.send(`Storage needs attention (${newlyBlocked.map(a => short(a.key,40)).join(', ')}). Free disk space to resume new work; active jobs continue. Required minimum: ${Math.max(...newlyBlocked.map(a => a.minimum_free_gib))} GiB.`);
    for (const alert of storage) {
      const key = `$storage:${alert.key}`, fingerprint = `${alert.blocked}:${alert.minimum_free_gib}`;
      if (this.state.seen[key] !== fingerprint && (alert.blocked || this.state.seen[key] !== undefined)) {
        recordActivity(notificationState, {repo:alert.key,key:'storage',kind:'notice'});
      }
      this.state.seen[key] = fingerprint;
    }
    const tasks = await this.backend.tasks();
    for (const task of tasks) {
      const fingerprint = `${task.state.session_id}:${task.state.attempt}:${task.state.status}:${task.state.finished_at}`;
      const previous = this.state.seen[task.key];
      const timestamp = task.state.updated_at ?? task.state.finished_at ?? '';
      const previousTime = observed[task.key] ?? previous?.match(/:(?:completed|failed|cancelled|paused):(.+)$/)?.[1];
      if (previousTime && timestamp && Date.parse(timestamp) < Date.parse(previousTime)) continue;
      if (timestamp) observed[task.key] = timestamp;
      const fresh = !initializing && notificationState.startedAt && timestamp && Date.parse(timestamp) >= Date.parse(notificationState.startedAt);
      if (previous !== fingerprint && (previous !== undefined || fresh)) {
        for (const activity of taskActivities(task)) recordActivity(notificationState, activity);
        // One-off jobs report their result right away; replying to it continues the job.
        const jobKey = `$job:${task.key}`;
        if (isJobId(task.state.loop_id) && task.state.status === 'completed' && this.state.seen[jobKey] !== fingerprint) {
          const result = task.lastMessage.trim() || 'The job finished without a summary.';
          await this.taskMessage(task, `${result.slice(0, 3600)}\n\nReply here to continue this job.`);
          this.state.seen[jobKey] = fingerprint;
        }
      }
      const action = requiredAction(task), actionKey = `$action:${task.key}`;
      const actionFingerprint = action ? createHash('sha256').update(action.key).digest('hex') : null;
      if (action && (previous !== undefined || fresh || task.state.status === 'paused' || task.state.status === 'retry-wait') && actionFingerprint !== this.state.seen[actionKey]) {
        if (!action.handoff || await this.backend.awaitingHuman?.(task) !== false) {
          await this.taskMessage(task, action.text, action.question, action.handoff);
        }
        this.state.seen[actionKey] = actionFingerprint!;
      } else if (!action && ['agent-running','completed'].includes(task.state.status) && !task.state.preparation_incomplete) delete this.state.seen[actionKey];
      if (['preparing','agent-running','completed'].includes(task.state.status)) {
        for (const kind of ['failed','paused','retrying','loop_failed','loop_paused','loop_retrying']) delete notificationState.pending[`${repoFor(task.key)}:${kind}:${task.key}`];
      }
      this.state.seen[task.key] = fingerprint;
      await this.persist();
    }
    for (const batch of await this.backend.activity?.(notificationState.cursors) ?? []) {
      for (const handoff of batch.handoffs ?? []) {
        const key = `$event-handoff:${batch.repo}:${handoff.key}`;
        if (this.state.seen[key]) continue;
        await this.api.send(handoff.text);
        this.state.seen[key] = 'sent';
        await this.persist();
      }
      for (const activity of batch.activities) recordActivity(notificationState, activity);
      notificationState.cursors[batch.repo] = batch.cursor;
    }
    for (const task of tasks) if (['preparing','agent-running','completed'].includes(task.state.status)) {
      for (const kind of ['failed','paused','retrying','loop_failed','loop_paused','loop_retrying']) delete notificationState.pending[`${repoFor(task.key)}:${kind}:${task.key}`];
    }
    // Catch up once after a missed morning, using the Toronto calendar (including DST).
    if (schedule.date > notificationState.lastBriefDate && schedule.hour >= (this.notifications.hour ?? 9)) {
      if (Object.keys(notificationState.pending).length) {
        await this.api.send(formatBrief(Object.values(notificationState.pending), schedule.date));
      }
      notificationState.pending = {};
      notificationState.lastBriefDate = schedule.date;
    }
    await this.persist();
    await this.flushPending();
    await this.notifyAttention();
  }

  /** Sends new attention items, and a daily reminder for each one still open. */
  private async notifyAttention(): Promise<void> {
    if (!this.attentionDir) return;
    const now = this.notifications.now?.() ?? new Date();
    for (const item of await listAttention(this.attentionDir)) {
      const reminder = item.notified_at !== null;
      if (reminder && now.getTime() - Date.parse(item.notified_at!) < ATTENTION_REMINDER_MS) continue;
      await this.sendAttention(item, reminder);
      await markAttentionNotified(this.attentionDir, item.id, now);
    }
  }

  private async sendAttention(item: AttentionItem, reminder: boolean): Promise<void> {
    const id = await this.api.send(formatAttentionMessage(item, reminder));
    this.state.messages[String(id)] = { key: `${ATTENTION_TARGET_PREFIX}${item.id}`, session: null, question: false };
    await this.persist();
  }

  /** "done" closes the item, "retry" reruns what raised it, anything else goes to the chief of staff with the item as context. */
  private async attentionReply(target: Target, text: string, updateId: number, images: TelegramImage[], messageId?: number): Promise<Target | undefined> {
    const item = this.attentionDir ? await readAttention(this.attentionDir, target.key.slice(ATTENTION_TARGET_PREFIX.length)) : null;
    if (!item) {
      await this.api.send('That item no longer exists. Use /attention for what is still open.');
      return;
    }
    const acknowledge = async (fallback: string) => {
      if (messageId !== undefined && this.api.react) await this.api.react(messageId).catch(() => this.api.send(fallback));
      else await this.api.send(fallback);
    };
    if (/^(done|resolved|fixed|handled|closed?|ok(ay)?)\b/i.test(text) && !images.length) {
      if (item.status === 'open') await resolveAttention(this.attentionDir!, item.id, 'closed by the user on Telegram');
      await acknowledge('Closed.');
      return target;
    }
    if (/^(retry|resume|rerun|run (it )?again)\b/i.test(text) && !images.length) {
      const task = item.source.task_key ? (await this.backend.tasks()).find(entry => entry.key === item.source.task_key) : undefined;
      if (!task) {
        await this.api.send(item.source.task_key ? 'I could not find that run any more. Use /status to see current tasks.' : 'There is nothing to rerun for this item. Reply "done" once you have handled it.');
        return target;
      }
      if (await this.backend.resume(task)) {
        await resolveAttention(this.attentionDir!, item.id, 'rerun requested by the user on Telegram');
        await acknowledge('Queued to run again.');
      } else await this.api.send('It could not be restarted. Check that it is still enabled, then try again.');
      return target;
    }
    if (this.chiefOfStaff) return this.toChiefOfStaff(text, formatAttentionMessage(item), updateId, messageId, images);
    await this.api.send('Reply "done" to close this item, or "retry" if it can run again.');
    return target;
  }

  private async flushPending(): Promise<void> {
    for (const task of await this.backend.tasks()) {
      const pending = this.state.pending[task.key];
      if (!pending || busy(task)) continue;
      // The run context cursor proves whether a later run consumed this comment.
      if ((task.state.last_seen_comment_id ?? 0) < pending.commentId) {
        const resumed = await this.backend.resume(task);
        await this.taskMessage(task, resumed ? 'Your saved follow-up is queued for another run.' : 'Your follow-up is saved on GitHub. The task could not be requeued; check its labels and open/closed state.');
      }
      delete this.state.pending[task.key];
      await this.persist();
    }
  }

  async receive(update: TelegramUpdate): Promise<void> {
    if (update.update_id < this.state.offset) return;
    const message = update.message;
    if (message && message.chat.type === 'private' && message.chat.id === this.authorized.chatId &&
        message.from?.id === this.authorized.userId && !message.from.is_bot) {
      try {
        const text = (message.text ?? message.caption ?? '').trim();
        const replyId = message.reply_to_message?.message_id;
        const replyText = message.reply_to_message ? (message.reply_to_message.text ?? message.reply_to_message.caption ?? '').trim() || undefined : undefined;
        if (message.document && !/^image\/(jpeg|png|gif|webp)$/.test(message.document.mime_type ?? '') && this.routesToChiefOfStaff(replyId, text)) {
          await this.fileToChiefOfStaff(text, replyText, update.update_id, message.message_id, message.document);
          this.state.offset = update.update_id + 1;
          await this.persist();
          return;
        }
        const image = messageImage(message);
        if (image && message.media_group_id) {
          const groups = this.state.mediaGroups ??= {};
          const group = groups[message.media_group_id] ??= {
            updateId: update.update_id, text: '', messageIds: [], images: [], updatedAt: Date.now(),
          };
          if (group.target) {
            await this.handleReply(text || 'Additional image context.', group.messageIds[0], update.update_id, [image], message.message_id);
          } else if (!group.messageIds.includes(message.message_id)) {
            if (group.images.length >= 10) throw new TelegramMediaError('Send at most 10 images per album.');
            group.messageIds.push(message.message_id);
            group.images.push(image);
            if (text) group.text += `${group.text ? '\n\n' : ''}${text}`;
            group.replyId ??= replyId;
            group.replyText ??= replyText;
            group.updatedAt = Date.now();
          }
        } else if (image) {
          const target = await this.handleMedia(text, replyId, update.update_id, [image], message.message_id, replyText);
          if (target) this.state.messages[String(message.message_id)] = target;
        } else if (text) await this.handleText(text, replyId, update.update_id, message.message_id, replyText);
      } catch (error) {
        if (!(error instanceof TelegramMediaError)) throw error;
        await this.api.send(error.message);
      }
    }
    // Save only after effects complete. A retried update reuses its GitHub comment marker.
    this.state.offset = update.update_id + 1;
    await this.persist();
  }

  private async flushMediaGroups(): Promise<void> {
    for (const [id, group] of Object.entries(this.state.mediaGroups ?? {})) {
      if (group.target || Date.now() - group.updatedAt < 2000) continue;
      try {
        const target = await this.handleMedia(group.text, group.replyId, group.updateId, group.images, group.messageIds[0], group.replyText);
        if (target) {
          group.target = target;
          for (const messageId of group.messageIds) this.state.messages[String(messageId)] = target;
          group.images = [];
        } else delete this.state.mediaGroups![id];
      } catch (error) {
        if (!(error instanceof TelegramMediaError)) throw error;
        await this.api.send(error.message);
        delete this.state.mediaGroups![id];
      }
      await this.persist();
    }
  }

  private async handleMedia(text: string, replyId: number | undefined, updateId: number, images: TelegramImage[], messageId?: number, replyText?: string): Promise<Target | undefined> {
    if (/^\/new(?:@\w+)?(?:\s|$)/.test(text)) return this.intake(text, updateId, images);
    if (this.routesToChiefOfStaff(replyId, text)) return this.toChiefOfStaff(text, replyText, updateId, messageId, images);
    return this.handleReply(text || 'Image context supplied through Telegram.', replyId, updateId, images, messageId);
  }

  /** Plain messages and replies that match no task message (or reply to the chief of staff) go to it. */
  private routesToChiefOfStaff(replyId: number | undefined, text: string): boolean {
    if (!this.chiefOfStaff || /^\/new(?:@\w+)?(?:\s|$)/.test(text)) return false;
    const target = replyId === undefined ? undefined : this.state.messages[String(replyId)];
    return !target || target.key === CHIEF_OF_STAFF_KEY;
  }

  private async toChiefOfStaff(text: string, replyText: string | undefined, updateId: number, messageId: number | undefined, images: TelegramImage[] = []): Promise<Target> {
    const cos = this.chiefOfStaff!;
    const attachments: string[] = [];
    if (images.length) {
      if (!this.api.downloadImage) throw new TelegramMediaError('Image downloads are unavailable in this bridge.');
      await fs.mkdir(cos.inbox, { recursive: true, mode: 0o700 });
      for (const [index, image] of images.entries()) {
        if ((image.file_size ?? 0) > MAX_IMAGE_BYTES) throw new TelegramMediaError('Images must be at most 8 MiB each.');
        const downloaded = await this.api.downloadImage(image.file_id);
        const file = path.join(cos.inbox, `${updateId}-${index + 1}.${downloaded.extension}`);
        await fs.writeFile(file, downloaded.bytes, { mode: 0o600 });
        attachments.push(file);
      }
    }
    await cos.enqueue({ update_id: updateId, message_id: messageId ?? 0, text, reply_to_text: replyText, attachments, received_at: new Date().toISOString() });
    return chiefOfStaffTarget();
  }

  private async fileToChiefOfStaff(text: string, replyText: string | undefined, updateId: number, messageId: number, document: { file_id: string; file_size?: number; file_name?: string }): Promise<void> {
    const cos = this.chiefOfStaff!;
    if (!this.api.downloadFile) throw new TelegramMediaError('File downloads are unavailable in this bridge.');
    if ((document.file_size ?? 0) > MAX_DOWNLOAD_BYTES) throw new TelegramMediaError('Telegram only lets bots download files up to 20 MB. Share a link instead.');
    const bytes = await this.api.downloadFile(document.file_id, MAX_DOWNLOAD_BYTES);
    await fs.mkdir(cos.inbox, { recursive: true, mode: 0o700 });
    const name = path.basename(document.file_name ?? 'file').replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '').slice(0, 100) || 'file';
    const file = path.join(cos.inbox, `${updateId}-${name}`);
    await fs.writeFile(file, bytes, { mode: 0o600 });
    await cos.enqueue({ update_id: updateId, message_id: messageId, text, reply_to_text: replyText, attachments: [file], received_at: new Date().toISOString() });
    this.state.messages[String(messageId)] = chiefOfStaffTarget();
  }

  private async imageMarkdown(repoId: string, updateId: number, images: TelegramImage[]): Promise<string> {
    if (!images.length) return '';
    if (!this.api.downloadImage || !this.backend.storeImage) throw new TelegramMediaError('Image uploads are unavailable in this bridge.');
    const downloaded: DownloadedImage[] = [];
    for (const image of images) {
      if ((image.file_size ?? 0) > MAX_IMAGE_BYTES) throw new TelegramMediaError('Images must be at most 8 MiB each.');
      downloaded.push(await this.api.downloadImage(image.file_id));
    }
    const urls: string[] = [];
    for (const [index, image] of images.entries()) {
      const key = createHash('sha256').update(`${this.namespace}:${repoId}:${updateId}:${image.file_unique_id}`).digest('hex');
      urls.push(await this.backend.storeImage(repoId, key, downloaded[index]!));
    }
    return `\n\n### Images supplied through Telegram\n\n${urls.map((url, index) => `![Telegram image ${index + 1}](${url})`).join('\n\n')}`;
  }

  private async intake(command: string, updateId: number, images: TelegramImage[] = []): Promise<Target | undefined> {
    const repos = await this.backend.repositories?.() ?? [];
    const result = resolveIntake(command.replace(/^\/new(?:@\w+)?\s*/, ''), repos);
    if (result.kind === 'invalid' || (result.kind === 'matched' && result.text.length > 8000)) {
      await this.api.send('Use /new <repo or alias> <task> (up to 8000 characters). Example: /new camera coach Improve framing tips. Use /repos for names and aliases.');
      return;
    }
    if (result.kind === 'ambiguous') {
      await this.api.send(`That name matches multiple repositories: ${result.ids.join(', ')}. Use a more specific name from /repos; no issue was created.`);
      return;
    }
    if (result.kind !== 'matched' || !this.backend.findIntake || !this.backend.createIntake) {
      await this.api.send('Unknown or unavailable repository. Use /repos for configured names and aliases.');
      return;
    }
    const { repo, text } = result;
    const records = this.state.intakes ??= {};
    const key = String(updateId);
    let record = records[key];
    if (!record) {
      const hash = createHash('sha256').update(`${this.namespace}:${this.authorized.chatId}:${updateId}`).digest('hex');
      record = records[key] = { stage: 'prepared', repoId: repo.id, marker: `<!-- symphony-intake:${hash} -->`, since: new Date(Date.now() - 300_000).toISOString() };
    }
    // Persist preparation before uploads; mark posting durably before the issue POST.
    await this.persist();
    if (!record.issue) {
      record.issue = await this.backend.findIntake(record.repoId, record.marker, record.since) ?? undefined;
      if (!record.issue && record.stage === 'prepared') {
        record.images ??= await this.imageMarkdown(record.repoId, updateId, images);
        record.stage = 'posting';
        await this.persist();
        try {
          record.issue = await this.backend.createIntake(record.repoId, text, record.marker, record.images);
        } catch {
          // POST may have succeeded despite a lost response. Never blindly repeat it.
          record.issue = await this.backend.findIntake(record.repoId, record.marker, record.since).catch(() => null) ?? undefined;
        }
      }
    }
    await this.persist();
    if (!record.issue) {
      await this.api.send(`${record.repoId}: issue creation could not be confirmed. Use /intakes to check again, and check GitHub before submitting another /new command.`);
      return;
    }
    const messageId = await this.api.send(`${record.repoId}#${record.issue.number}: ${record.issue.title}\n${record.issue.url}\n\nCaptured with requires-grooming. Symphony will gather context and ask questions if needed when the orchestrator runs. Reply to this message with more text or images, or answer the bot's grooming questions here.`);
    const target = { key: `${record.repoId}#${record.issue.number}`, session: null, question: false };
    this.state.messages[String(messageId)] = target;
    await this.persist();
    return target;
  }

  private async handleText(text: string, replyId: number | undefined, updateId: number, messageId?: number, replyText?: string): Promise<void> {
    if (this.chiefOfStaff && /^\/stop(?:@\w+)?$/.test(text)) {
      if (!(await this.chiefOfStaff.stop())) await this.api.send('Nothing is running. (Use /status for Symphony tasks.)');
      return;
    }
    if (this.chiefOfStaff && /^\/cos(?:@\w+)?(?:\s+reset)?$/.test(text)) {
      if (/reset$/.test(text)) {
        await this.chiefOfStaff.reset();
        await this.api.send('Done. Your next message starts a new conversation (my NOTES.md carries over).');
      } else await this.api.send(this.chiefOfStaff.describe());
      return;
    }
    if (/^\/repos(?:@\w+)?$/.test(text)) {
      const repos = await this.backend.repositories?.() ?? [];
      await this.api.send(repos.map(repo => `${repo.id}: ${repo.repository}${repo.aliases?.length ? ` (aliases: ${repo.aliases.join(", ")})` : ''}`).join('\n') || 'No repositories configured for intake.');
      return;
    }
    if (/^\/new(?:@\w+)?(?:\s|$)/.test(text)) {
      await this.intake(text, updateId);
      return;
    }
    const tasks = await this.backend.tasks();
    if (/^\/(start|help)(?:@\w+)?$/.test(text)) {
      await this.api.send(`Symphony is connected. Use /repos to list repositories, /new <repo> <task> to capture an idea for grooming, /intakes to recover uncertain captures, /status or /questions, and /attention for anything waiting on you (missing connections, permissions, deadlines, stuck runs). Reply to a task message to save instructions on GitHub and resume eligible tasks. You can attach photos or image files with /new in the caption, or reply with images to a task message. Running tasks consume follow-ups in a later run.${this.chiefOfStaff
        ? '\n\nAnything else you send goes to your chief of staff, who can answer questions, create issues, start background jobs and do hands-on work. /cos shows its status, /stop ends its current turn, /cos reset starts a new conversation.' : ''}`);
      return;
    }
    if (/^\/intakes(?:@\w+)?$/.test(text)) {
      const captures = Object.values(this.state.intakes ?? {});
      for (const record of captures) {
        if (!record.issue) {
          record.issue = await this.backend.findIntake?.(record.repoId, record.marker, record.since) ?? undefined;
        }
      }
      await this.persist();
      await this.api.send(captures.slice(-10).map(record => record.issue
        ? `${record.repoId}#${record.issue.number}: ${record.issue.url}`
        : `${record.repoId}: creation unconfirmed. Check GitHub before submitting again.`).join('\n') || 'No Telegram captures recorded.');
      return;
    }
    if (/^\/attention(?:@\w+)?$/.test(text)) {
      const open = this.attentionDir ? await listAttention(this.attentionDir) : [];
      for (const item of open) await this.sendAttention(item, true);
      const questions = tasks.filter(task => requiredAction(task)?.question).length;
      if (!open.length) await this.api.send(`Nothing needs your attention right now.${questions ? ` ${questions} task question${questions === 1 ? ' is' : 's are'} waiting: /questions.` : ''}`);
      else if (questions) await this.api.send(`Also ${questions} task question${questions === 1 ? '' : 's'} waiting: /questions.`);
      return;
    }
    if (/^\/status(?:@\w+)?$/.test(text)) {
      await this.api.send(tasks.map((task) => `${task.key}: ${task.state.status}`).join('\n') || 'No Symphony runs found.');
      return;
    }
    if (/^\/questions(?:@\w+)?$/.test(text)) {
      let sent = false;
      for (const task of tasks) {
        const action = requiredAction(task);
        if (!action || (!action.question && !action.handoff)) continue;
        if (action.handoff && await this.backend.awaitingHuman?.(task) === false) continue;
        await this.taskMessage(task, action.text, action.question, action.handoff);
        sent = true;
        await this.persist();
      }
      if (!sent) await this.api.send('No tasks waiting for input.');
      return;
    }
    if (this.routesToChiefOfStaff(replyId, text)) {
      if (messageId !== undefined) this.state.messages[String(messageId)] = chiefOfStaffTarget();
      await this.toChiefOfStaff(text, replyText, updateId, messageId);
      return;
    }
    await this.handleReply(text, replyId, updateId, [], messageId);
  }

  private async handleReply(text: string, replyId: number | undefined, updateId: number, images: TelegramImage[] = [], messageId?: number): Promise<Target | undefined> {
    const tasks = await this.backend.tasks();
    const target = replyId === undefined ? undefined : this.state.messages[String(replyId)];
    if (target?.key.startsWith(ATTENTION_TARGET_PREFIX)) return this.attentionReply(target, text, updateId, images, messageId);
    if (this.chiefOfStaff && (!target || target.key === CHIEF_OF_STAFF_KEY)) {
      return this.toChiefOfStaff(text, undefined, updateId, messageId, images);
    }
    const task = target && tasks.find((entry) => entry.key === target.key);
    if (!target) {
      await this.api.send('Reply to one of my task messages so I can identify the repository and issue. Use /questions for pending questions, or send an image with /new <repo> <task> as its caption.');
      return;
    }
    if (target.question && (!task || target.session !== task.state.session_id || task.state.status !== 'paused' || task.state.pause_reason !== 'needs-info')) {
      await this.api.send('That question belongs to an earlier run or has already been answered. Use /questions for current questions.');
      return;
    }
    if (target.handoff && (!task || target.session !== task.state.session_id || !requiredAction(task)?.handoff ||
        await this.backend.awaitingHuman?.(task) === false)) {
      await this.api.send('That handoff is no longer waiting for input. Use /questions for current handoffs.');
      return;
    }
    const capture = Object.values(this.state.intakes ?? {}).find(record => record.issue && `${record.repoId}#${record.issue.number}` === target.key);
    if (!task && (!capture?.issue || !this.backend.capturedComment)) {
      await this.api.send('That task is no longer available. Use /questions for current questions.');
      return;
    }
    const repoId = capture?.repoId ?? target.key.slice(0, target.key.lastIndexOf('#'));
    const markdown = await this.imageMarkdown(repoId, updateId, images);
    const marker = `<!-- symphony-telegram:${this.authorized.chatId}:${updateId} -->`;
    const body = `User instruction received through the authorized Telegram bridge:\n\n${text}${markdown}`;
    if (!task) {
      await this.backend.capturedComment!(capture!.repoId, capture!.issue!.number, marker, body);
      await this.api.send('Context saved on the GitHub issue.');
      return target;
    }
    const commentId = await this.backend.comment(task, marker, body);
    if (busy(task)) {
      this.state.pending[task.key] = { commentId };
      await this.persist();
      await this.api.send(`${task.state.loop_id ? 'Saved locally for this scheduled loop.' : 'Saved on GitHub.'} The agent is running; I will queue your follow-up when this run finishes. It has not received this instruction yet.`);
      return target;
    }
    const resumed = await this.backend.resume(task, {
      handoff: target.handoff,
      approvePlan: target.handoff && task.state.agent_mode === 'planning' && /^implement$/i.test(text),
    });
    if (resumed) {
      // A cosmetic acknowledgment failure must not replay the GitHub write or resume.
      if (messageId !== undefined) await this.api.react?.(messageId).catch(() => {});
    } else {
      await this.api.send(task.state.loop_id ? 'Saved locally. This scheduled loop cannot resume; check whether it is enabled and still waiting for input.' : 'Saved on GitHub. This task needs manual attention before it can resume (for example, it is closed, blocked, or an interactive handoff).');
    }
    return target;
  }
}

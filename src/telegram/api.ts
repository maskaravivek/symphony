import fs from 'node:fs/promises';
import path from 'node:path';
import { MAX_IMAGE_BYTES, TelegramMediaError, imageExtension, type DownloadedImage, type TelegramImage } from './media.js';

export interface TelegramMessage {
  message_id: number;
  chat: { id: number; type: string };
  from?: { id: number; is_bot?: boolean };
  text?: string;
  caption?: string;
  media_group_id?: string;
  photo?: Array<TelegramImage & { width: number; height: number }>;
  document?: TelegramImage & { mime_type?: string; file_name?: string };
  reply_to_message?: { message_id: number; text?: string; caption?: string };
}

export interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
}

export interface TelegramApi {
  downloadImage?(fileId: string): Promise<DownloadedImage>;
  /** Downloads any file up to `maxBytes` (Telegram's bot API serves at most 20 MB). */
  downloadFile?(fileId: string, maxBytes: number): Promise<Uint8Array>;
  updates(offset: number, timeoutSeconds?: number): Promise<TelegramUpdate[]>;
  send(text: string): Promise<number>;
  /** Sends a local file: images as photos, everything else as a document. */
  sendFile?(filePath: string, caption?: string): Promise<number>;
  react?(messageId: number, emoji?: string): Promise<void>;
  typing?(): Promise<void>;
}

export const MAX_DOWNLOAD_BYTES = 20 * 1024 * 1024;
export const MAX_UPLOAD_BYTES = 45 * 1024 * 1024;

export class TelegramBotApi implements TelegramApi {
  constructor(private token: string, private chatId: number) {}

  async downloadImage(fileId: string): Promise<DownloadedImage> {
    const bytes = await this.download(fileId, MAX_IMAGE_BYTES, 'Images must be at most 8 MiB each.');
    return { bytes, extension: imageExtension(bytes) };
  }

  async downloadFile(fileId: string, maxBytes: number): Promise<Uint8Array> {
    return this.download(fileId, Math.min(maxBytes, MAX_DOWNLOAD_BYTES), `Files must be at most ${Math.floor(Math.min(maxBytes, MAX_DOWNLOAD_BYTES) / 1024 / 1024)} MB.`);
  }

  private async download(fileId: string, maxBytes: number, tooLarge: string): Promise<Buffer> {
    const file = await this.call<{ file_path?: string; file_size?: number }>('getFile', { file_id: fileId });
    if ((file.file_size ?? 0) > maxBytes) throw new TelegramMediaError(tooLarge);
    if (!file.file_path || !/^[a-zA-Z0-9_./-]+$/.test(file.file_path) || file.file_path.split('/').includes('..')) {
      throw new Error('Telegram returned an invalid file path');
    }
    let response: Response;
    try {
      response = await fetch(`https://api.telegram.org/file/bot${this.token}/${file.file_path}`, {
        signal: AbortSignal.timeout(45_000), redirect: 'error',
      });
    } catch { throw new Error('Telegram image download failed'); }
    if (!response.ok || !response.body) throw new Error('Telegram image download failed');
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > maxBytes) throw new TelegramMediaError(tooLarge);
        chunks.push(value);
      }
    } catch (error) {
      await reader.cancel().catch(() => {});
      if (error instanceof TelegramMediaError) throw error;
      throw new Error('Telegram image download failed');
    } finally { reader.releaseLock(); }
    return Buffer.concat(chunks);
  }

  async username(): Promise<string> {
    const bot = await this.call<{ username: string }>('getMe', {});
    return bot.username;
  }

  private async call<T>(method: string, body: object): Promise<T> {
    // Never include fetch errors or API URLs in logs: URLs contain the bot token.
    let response: Response;
    try {
      response = await fetch(`https://api.telegram.org/bot${this.token}/${method}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(45_000),
      });
    } catch {
      throw new Error(`Telegram ${method} network request failed`);
    }
    if (!response.ok) throw new Error(`Telegram ${method} failed (HTTP ${response.status})`);
    const payload = await response.json() as { ok: boolean; result: T };
    if (!payload.ok) throw new Error(`Telegram ${method} was rejected`);
    return payload.result;
  }

  async updates(offset: number, timeoutSeconds = 30): Promise<TelegramUpdate[]> {
    return this.call('getUpdates', { offset, timeout: timeoutSeconds, allowed_updates: ['message'] });
  }

  async react(messageId: number, emoji = '👍'): Promise<void> {
    await this.call<boolean>('setMessageReaction', {
      chat_id: this.chatId,
      message_id: messageId,
      reaction: [{ type: 'emoji', emoji }],
      is_big: false,
    });
  }

  async typing(): Promise<void> {
    await this.call<boolean>('sendChatAction', { chat_id: this.chatId, action: 'typing' });
  }

  async sendFile(filePath: string, caption?: string): Promise<number> {
    const bytes = await fs.readFile(filePath);
    if (bytes.length > MAX_UPLOAD_BYTES) throw new TelegramMediaError(`Files sent to Telegram must be at most ${MAX_UPLOAD_BYTES / 1024 / 1024} MB.`);
    let photo = false;
    try { photo = imageExtension(bytes) !== 'gif' && bytes.length <= 10 * 1024 * 1024; } catch { photo = false; }
    const form = new FormData();
    form.set('chat_id', String(this.chatId));
    if (caption) form.set('caption', caption.slice(0, 1000));
    form.set(photo ? 'photo' : 'document', new Blob([bytes]), path.basename(filePath));
    let response: Response;
    try {
      response = await fetch(`https://api.telegram.org/bot${this.token}/${photo ? 'sendPhoto' : 'sendDocument'}`, {
        method: 'POST', body: form, signal: AbortSignal.timeout(120_000),
      });
    } catch {
      throw new Error('Telegram file upload network request failed');
    }
    if (!response.ok) throw new Error(`Telegram file upload failed (HTTP ${response.status})`);
    const payload = await response.json() as { ok: boolean; result: { message_id: number } };
    if (!payload.ok) throw new Error('Telegram file upload was rejected');
    return payload.result.message_id;
  }

  async send(text: string): Promise<number> {
    const message = await this.call<{ message_id: number }>('sendMessage', {
      chat_id: this.chatId,
      text: text.slice(0, 4000),
      link_preview_options: { is_disabled: true },
    });
    return message.message_id;
  }
}

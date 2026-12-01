import fs from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

/**
 * Messages the chief of staff (or a job) wants delivered to Telegram mid-turn. Agents never see the bot
 * token: they drop items here with `symphony telegram-send`, and the bridge sends them in order.
 */
export interface OutboxItem {
  text?: string;
  /** A copy of the file, kept inside the outbox until it is sent. */
  file?: string;
  created_at: string;
}

export const outboxDirectory = (stateDir: string) => path.join(stateDir, 'outbox');
const MAX_FILE_BYTES = 45 * 1024 * 1024;

export async function enqueueOutbox(stateDir: string, input: { text?: string; filePath?: string }): Promise<string> {
  const text = input.text?.trim();
  if (!text && !input.filePath) throw new Error('Nothing to send: give a message and/or --file');
  const dir = outboxDirectory(stateDir);
  await fs.mkdir(path.join(dir, 'files'), { recursive: true, mode: 0o700 });
  const id = `${Date.now().toString().padStart(15, '0')}-${randomBytes(4).toString('hex')}`;
  let file: string | undefined;
  if (input.filePath) {
    const source = path.resolve(input.filePath);
    const stat = await fs.stat(source);
    if (!stat.isFile()) throw new Error(`Not a file: ${source}`);
    if (stat.size > MAX_FILE_BYTES) throw new Error(`File is larger than ${MAX_FILE_BYTES / 1024 / 1024} MB`);
    file = path.join(dir, 'files', `${id}-${path.basename(source).replace(/[^A-Za-z0-9._-]/g, '_')}`);
    await fs.copyFile(source, file);
  }
  const item: OutboxItem = { ...(text ? { text } : {}), ...(file ? { file } : {}), created_at: new Date().toISOString() };
  const temporary = path.join(dir, `.${id}.tmp`);
  await fs.writeFile(temporary, JSON.stringify(item), { mode: 0o600 });
  await fs.rename(temporary, path.join(dir, `${id}.json`));
  return id;
}

/**
 * Sends queued items oldest first. An item is removed only after Telegram accepted it, so a failure
 * leaves it (and everything after it) for the next cycle. Unreadable items are dropped.
 */
export async function drainOutbox(stateDir: string, deliver: (item: OutboxItem) => Promise<number[]>): Promise<number[]> {
  const dir = outboxDirectory(stateDir);
  const names = (await fs.readdir(dir).catch(() => [] as string[])).filter((name) => /^\d{15}-[a-f0-9]{8}\.json$/.test(name)).sort();
  const sent: number[] = [];
  for (const name of names) {
    const file = path.join(dir, name);
    let item: OutboxItem;
    try {
      item = JSON.parse(await fs.readFile(file, 'utf8')) as OutboxItem;
      if (typeof item !== 'object' || item === null || (item.text === undefined && item.file === undefined)) throw new Error('invalid');
      if (item.file && path.dirname(path.resolve(item.file)) !== path.join(dir, 'files')) throw new Error('invalid');
    } catch {
      await fs.rm(file, { force: true });
      continue;
    }
    sent.push(...await deliver(item));
    await fs.rm(file, { force: true });
    if (item.file) await fs.rm(item.file, { force: true });
  }
  return sent;
}

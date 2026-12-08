import { chmod, mkdir, readFile, rename, writeFile, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

export type Chat = { id: string; name: string; type: 'private' | 'group' };
export type AttachmentKind = 'image' | 'file' | 'video' | 'voice' | 'sticker';
export type AttachmentSummary = { name?: string; kind: AttachmentKind; size?: number; ext?: string };
export type CachedAttachment = { id: string; name: string; kind: AttachmentKind; mimeType: string; size: number; storageName: string };
export type Message = {
  id: string; time: number; sender: string; text: string; kind: string; fromMe: boolean;
  attachmentMeta?: AttachmentSummary[];
  attachments?: CachedAttachment[];
};
export type CachedChat = { chat: Chat; cursor?: string; messages: Message[]; updatedAt?: number };
export type Notice = { chatId: string; title: string; fromMessageId: string | null; messageId: string; revision: string;
  /** Retain an undelivered batch independently of the bounded shared message cache. */
  messages?: Message[] };
/** Pending entries keep their insertion order; each new batch has its own chat/revision key. */
export type Consumer = { accountId: string; enabled: boolean; chats: Chat[]; pending: Record<string, Notice> };
export type Account = { chats: Record<string, CachedChat>; verifiedAt?: number; fingerprint?: string };
export type State = { version: 1; accounts: Record<string, Account>; consumers: Record<string, Consumer>; activeAccount?: string };
const empty = (): State => ({ version: 1, accounts: {}, consumers: {} });

/** Account data is private to this provider and never stored in a note's state. */
export class WeChatStore {
  value = empty();
  private queue: Promise<unknown> = Promise.resolve();
  private listeners = new Set<() => void>();
  constructor(private readonly directory: string) {}
  async open() {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    await chmod(this.directory, 0o700);
    let raw: any;
    try { raw = JSON.parse(await readFile(join(this.directory, 'connection.json'), 'utf8')); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
    if (raw?.version === 1 && raw.accounts && raw.consumers) { this.value = raw; return; }
    throw new Error('微信连接数据格式无法识别；已保留原文件。');
  }
  subscribe(listener: () => void) { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  touch() { for (const listener of this.listeners) listener(); }
  update<T>(change: (state: State) => T): Promise<T> {
    const run = this.queue.then(async () => {
      const next = structuredClone(this.value);
      const result = change(next);
      if (JSON.stringify(next) !== JSON.stringify(this.value)) {
        const temporary = join(this.directory, `.${randomUUID()}.tmp`);
        try {
          await writeFile(temporary, JSON.stringify(next), { mode: 0o600, flag: 'wx' });
          await rename(temporary, join(this.directory, 'connection.json'));
        } finally { await rm(temporary, { force: true }); }
        this.value = next;
        this.touch();
      }
      return result;
    });
    this.queue = run.catch(() => {});
    return run;
  }
  async drain() { await this.queue; }
}

function cleanName(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const leaf = value.split(/[\\/]/).pop()?.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  if (!leaf || leaf === '.' || leaf === '..') return undefined;
  return leaf.slice(0, 200);
}

function cleanExt(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const ext = value.trim().replace(/^\.+/, '').toLowerCase();
  return /^[a-z0-9]{1,16}$/.test(ext) ? ext : undefined;
}

function cleanSize(value: unknown): number | undefined {
  const numeric = typeof value === 'number' ? value : typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value.trim()) : NaN;
  return Number.isSafeInteger(numeric) && numeric >= 0 ? numeric : undefined;
}

function extractAttachmentMeta(raw: any): AttachmentSummary[] | undefined {
  const summaries: AttachmentSummary[] = [];
  const push = (kind: AttachmentKind, item: any) => {
    if (summaries.length >= 8) return;
    const row = item && typeof item === 'object' ? item : {};
    const name = cleanName(row.name ?? row.file_name ?? row.title);
    const size = cleanSize(row.file_size ?? row.size ?? row.total_len);
    const ext = cleanExt(row.file_ext ?? row.ext);
    summaries.push({ kind, ...(name ? { name } : {}), ...(size !== undefined ? { size } : {}), ...(ext ? { ext } : {}) });
  };
  if (Array.isArray(raw?.files)) for (const item of raw.files) push('file', item);
  if (Array.isArray(raw?.images)) for (const item of raw.images) push(raw.kind === 'sticker' ? 'sticker' : 'image', item);
  if (Array.isArray(raw?.videos)) for (const item of raw.videos) push('video', item);
  if (raw?.voice && typeof raw.voice === 'object') push('voice', raw.voice);
  return summaries.length ? summaries : undefined;
}

export function normalize(raw: any): Message {
  if (!Number.isInteger(raw?.id?.local_id) || !Number.isFinite(raw?.create_time)) throw new Error('微信消息结构变化，已保留原同步位置。');
  const attachmentMeta = extractAttachmentMeta(raw);
  return {
    id: String(raw.id.local_id), time: raw.create_time,
    sender: typeof raw.sender === 'string' ? raw.sender : String(raw.sender?.display_name ?? raw.sender?.name ?? ''),
    text: typeof raw.text === 'string' ? raw.text.slice(0, 16000) : '',
    kind: String(raw.kind ?? 'unknown'), fromMe: raw.is_from_me === true,
    ...(attachmentMeta ? { attachmentMeta } : {}),
  };
}
export function mergeMessages(previous: Message[], incoming: Message[], limit = 200): Message[] {
  const rows = new Map(previous.map(row => [row.id, row]));
  for (const row of incoming) {
    const prior = rows.get(row.id);
    rows.set(row.id, {
      ...prior,
      ...row,
      ...(row.attachments ?? prior?.attachments ? { attachments: row.attachments ?? prior?.attachments } : {}),
      ...(row.attachmentMeta ?? prior?.attachmentMeta ? { attachmentMeta: row.attachmentMeta ?? prior?.attachmentMeta } : {}),
    });
  }
  return [...rows.values()].sort((a, b) => a.time - b.time || Number(a.id) - Number(b.id)).slice(-limit);
}

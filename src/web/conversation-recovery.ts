import type { ContentIdentity } from '../content-identity';
import { validComposerDraftUpdate, validSavedComposerDraft, validSavedConversation, type ComposerDraftUpdate, type SavedConversation } from '../conversation-recovery-contract';
import { parseSavedFile, SAVED_FILE_LIMITS, type SerializedSavedFile } from '@dsh-workbench/runtime/internal';
import { NATIVE_ENVELOPE, validNativeMessage } from '../native-conversation-contract';
import { getWorkingSetStore, type WorkingSetStore, type WorkingSetKey } from './working-set';

export const conversationRecoveryKey = (desktopId: string, sessionId: string, kind: 'messages' | 'draft'): WorkingSetKey =>
  ({ desktopId, objectId: sessionId, kind, schema: 1, query: 'conversation' });
const attachmentKey = (desktopId: string, sessionId: string, id: string): WorkingSetKey =>
  ({ desktopId, objectId: sessionId, kind: 'draft', schema: 1, query: 'conversation.attachment', input: { id } });
type DraftReferences = { version: 2; revision: string; text: string; attachmentCount: number; attachments: { id: string; kind: 'image' | 'file' }[] };
export interface ComposerDraftWriter { initialized: boolean; revision?: string; attachmentSizes: Map<string, number> }
export const composerDraftWriter = (): ComposerDraftWriter => ({ initialized: false, attachmentSizes: new Map() });
function draftReferences(value: unknown): value is DraftReferences {
  if (!value || typeof value !== 'object') return false;
  const row = value as DraftReferences;
  return row.version === 2 && typeof row.revision === 'string' && Array.isArray(row.attachments) && validComposerDraftUpdate({ ...row, version: 1 });
}
export async function readSavedConversation(identity: ContentIdentity, desktopId: string, sessionId: string, store = getWorkingSetStore()) {
  const saved = await store.read<SavedConversation>(identity, conversationRecoveryKey(desktopId, sessionId, 'messages'));
  return saved?.persisted && validSavedConversation(saved.value) && saved.value.sessionId === sessionId ? saved : undefined;
}
export async function readSavedComposer(identity: ContentIdentity, desktopId: string, sessionId: string, store = getWorkingSetStore(), writer?: ComposerDraftWriter) {
  const current = await store.updateProtected<unknown, unknown>(identity, conversationRecoveryKey(desktopId, sessionId, 'draft'), value => ({ result: value }));
  if (current === undefined) { if (writer) { writer.initialized = true; writer.revision = undefined; } return; }
  const saved = { value: current, persisted: true };
  if (!draftReferences(saved.value)) throw new Error('Invalid saved composer');
  const attachments = await Promise.all(saved.value.attachments.map(async item => {
    const stored = await store.read<SerializedSavedFile>(identity, attachmentKey(desktopId, sessionId, item.id), { strict: true });
    const file = parseSavedFile(stored?.value);
    if (!stored?.persisted || !file) throw new Error('Saved draft attachment is unavailable');
    return { ...item, file };
  }));
  const value = { ...saved.value, version: 1 as const, attachments };
  if (!validSavedComposerDraft(value)) throw new Error('Invalid saved composer attachments');
  if (writer) {
    writer.initialized = true; writer.revision = saved.value.revision;
    writer.attachmentSizes = new Map(attachments.map(item => [item.id, item.file.size]));
  }
  return { ...saved, value };
}

/** The new page may become readable before its input has been restored. The
 * handoff waits for the native composer to acknowledge the latest durable draft. */
export function refreshConversationRecovery(frame: HTMLIFrameElement, sessionId: string, token: string, connectionId: string,
  signal?: AbortSignal, owner: Window = window): Promise<void> {
  return new Promise((resolve, reject) => {
    const requestId = crypto.randomUUID(), source = frame.contentWindow;
    if (!source || signal?.aborted) { reject(new Error('Conversation retired')); return; }
    const finish = (error?: Error) => {
      clearTimeout(timer); owner.removeEventListener('message', receive); signal?.removeEventListener('abort', abort);
      error ? reject(error) : resolve();
    };
    const receive = (event: MessageEvent) => {
      const value = event.data;
      if (event.source !== source || event.origin !== owner.location.origin || !validNativeMessage(value, 'native-to-host')
        || value.type !== 'recovery-ready' || value.token !== token || value.sessionId !== sessionId || value.connectionId !== connectionId || value.requestId !== requestId) return;
      finish(value.accepted === true ? undefined : new Error('Conversation draft could not be restored'));
    };
    const abort = () => finish(new Error('Conversation retired'));
    const timer = setTimeout(() => finish(new Error('Conversation draft recovery timed out')), 4_500);
    owner.addEventListener('message', receive); signal?.addEventListener('abort', abort, { once: true });
    source.postMessage({ ...NATIVE_ENVELOPE, type: 'recovery-refresh', requestId, token, sessionId, connectionId }, owner.location.origin);
  });
}

/** Commit immutable files first, then one small draft manifest. Text edits
 * write no file bytes. A missing file never becomes an empty attachment list. */
export async function saveComposerDraft(identity: ContentIdentity, desktopId: string, sessionId: string, draft: ComposerDraftUpdate,
  store = getWorkingSetStore(), active = () => true, writer: ComposerDraftWriter = composerDraftWriter()): Promise<void> {
  if (!validComposerDraftUpdate(draft)) throw new Error('Invalid composer update');
  const key = conversationRecoveryKey(desktopId, sessionId, 'draft');
  if (!writer.initialized) await readSavedComposer(identity, desktopId, sessionId, store, writer);
  const attachmentSizes = writer.attachmentSizes;
  let bytes = 0;
  for (const item of draft.attachments ?? []) {
    const knownSize = !item.file ? attachmentSizes?.get(item.id) : undefined;
    if (knownSize !== undefined) {
      bytes += knownSize;
      if (bytes > SAVED_FILE_LIMITS.totalBytes) throw new Error('Draft attachment budget exceeded');
      continue;
    }
    const fileKey = attachmentKey(desktopId, sessionId, item.id);
    const stored = await store.read<SerializedSavedFile>(identity, fileKey, { strict: true });
    const file = item.file ?? parseSavedFile(stored?.value);
    if (!file || (!item.file && !stored?.persisted) || (bytes += file.size) > SAVED_FILE_LIMITS.totalBytes) throw new Error('Saved draft attachment is unavailable');
    if (!active()) throw new Error('Conversation retired');
    if (item.file && stored?.persisted && JSON.stringify(stored.value) !== JSON.stringify(item.file)) throw new Error('Draft attachment identity changed');
    if (item.file && !stored?.persisted) {
      if ((await store.save(identity, fileKey, item.file)).status !== 'saved') throw new Error('Draft attachment save failed');
    }
    attachmentSizes?.set(item.id, file.size);
  }
  if (!active()) throw new Error('Conversation retired');
  const value: DraftReferences = { version: 2, revision: crypto.randomUUID(), text: draft.text, attachmentCount: draft.attachmentCount,
    attachments: (draft.attachments ?? []).map(({ id, kind }) => ({ id, kind })) };
  const previous = await store.updateProtected<DraftReferences, DraftReferences | undefined>(identity, key, current => {
    if (!active()) throw new Error('Conversation retired');
    if (current && !draftReferences(current)) throw new Error('Saved draft is invalid');
    if (current?.revision !== writer.revision) throw new Error('其他页面已更新草稿，当前输入仍在，请保留当前页面。');
    return { value, result: current };
  });
  writer.revision = value.revision;
  if (previous) {
    const retained = new Set(value.attachments.map(item => item.id));
    await Promise.all(previous.attachments.filter(item => !retained.has(item.id)).map(item => {
      attachmentSizes?.delete(item.id); return store.remove(identity, attachmentKey(desktopId, sessionId, item.id));
    }));
  }
}

/** One document/generation owns writes to one verified storage partition. */
export function bindConversationRecovery(options: {
  identity: ContentIdentity; desktopId: string; sessionId: string; connectionId: string;
  frame: () => HTMLIFrameElement | null; token: () => string; store?: WorkingSetStore; owner?: Window;
}) {
  const owner = options.owner ?? window, store = options.store ?? getWorkingSetStore();
  let active = true;
  let writes = Promise.resolve();
  const writer = composerDraftWriter();
  const receive = (event: MessageEvent) => {
    const value = event.data;
    if (!active || event.origin !== owner.location.origin || !event.source || event.source !== options.frame()?.contentWindow
      || !validNativeMessage(value, 'native-to-host') || !['recovery-read', 'recovery-write'].includes(value.type)
      || value.token !== options.token() || value.sessionId !== options.sessionId || value.connectionId !== options.connectionId) return;
    const token = value.token, frame = options.frame();
    const reply = (result: Record<string, unknown>) => {
      if (active && options.frame() === frame && options.token() === token) frame?.contentWindow?.postMessage({ ...NATIVE_ENVELOPE,
        type: 'recovery-result', requestId: value.requestId, token, sessionId: options.sessionId, connectionId: options.connectionId, ...result }, owner.location.origin);
    };
    if (value.type === 'recovery-read') {
      writes = writes.catch(() => {}).then(async () => {
        if (!active || options.token() !== token) return;
        const saved = await readSavedComposer(options.identity, options.desktopId, options.sessionId, store, writer);
        reply({ accepted: true, ...(saved ? { draft: saved.value } : {}) });
      });
      void writes.catch(() => reply({ accepted: false }));
    } else {
      writes = writes.catch(() => {}).then(async () => {
        if (!active || options.token() !== token) return;
        if (value.draft) await saveComposerDraft(options.identity, options.desktopId, options.sessionId, value.draft, store, () => active && options.token() === token, writer);
        if (value.conversation && (await store.save(options.identity, conversationRecoveryKey(options.desktopId, options.sessionId, 'messages'), value.conversation)).status === 'failed') throw new Error('Conversation save failed');
      });
      void writes.then(() => reply({ accepted: true }), () => reply({ accepted: false }));
    }
  };
  const revoke = () => { active = false; };
  owner.addEventListener('message', receive);
  owner.addEventListener('worka-owner-revoked', revoke);
  return () => { active = false; owner.removeEventListener('message', receive); owner.removeEventListener('worka-owner-revoked', revoke); };
}

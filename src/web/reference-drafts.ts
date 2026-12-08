import { ui } from './ui-copy';
import type { CommentContextV1 } from '../comment-contract';
import { recordReferenceDiagnostic } from './reference-diagnostics';

export interface ReferenceDraft {
  referenceOwner?: import('../conversation-reference-contract').ConversationReferenceOwner;
  key: string;
  desktopId: string;
  commentId: string;
  messageId: string;
  body: string;
  context: CommentContextV1;
  status: 'draft' | 'pending' | 'review' | 'review-sending';
  updatedAt: number;
  /** Structured-cloned binary pixels live in the same IndexedDB transaction as the draft. */
  screenshot?: import('./comment-screenshot').FrozenCommentScreenshot;
  captureError?: string;
  route?: import('../conversation-reference-contract').RecordMessageRoute;
  reviewGroup?: { requestId:string; owner:import('../conversation-reference-contract').ConversationReferenceOwner; route?:import('../conversation-reference-contract').RecordMessageRoute; revision?:number };
}

const DB_NAME = 'worka-reference-drafts';
const STORE = 'drafts';
type StoredReferenceDraft = Omit<ReferenceDraft, 'screenshot'> & {
  screenshot?: ReferenceDraft['screenshot'] | { metadata: NonNullable<ReferenceDraft['screenshot']>['metadata']; bytes: Uint8Array };
};
let database: Promise<IDBDatabase> | undefined;
let writes: Promise<unknown> = Promise.resolve();
function open() {
  return database ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE, { keyPath: 'key' });
    request.onerror = () => { database = undefined; reject(request.error ?? new Error(ui("本机草稿存储不可用"))); };
    request.onsuccess = () => { request.result.onversionchange = () => { request.result.close(); database = undefined; }; resolve(request.result); };
  }).catch(error => { database = undefined; throw error; });
}
function transaction<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore, done: (value: T) => void) => void): Promise<T> {
  return open().then(db => new Promise<T>((resolve, reject) => {
    const tx = db.transaction(STORE, mode);
    tx.onerror = () => reject(tx.error ?? new Error(ui("本机草稿保存失败")));
    tx.onabort = () => reject(tx.error ?? new Error(ui("本机草稿保存中断")));
    let value: T;
    tx.oncomplete = () => resolve(value);
    run(tx.objectStore(STORE), next => { value = next; });
  }));
}
export function draftKey(desktopId: string, commentId: string, messageId?: string, connectionId = 'local', profileKey = window.__WORKBENCH__?.profileKey ?? location.origin) {
  return `${connectionId === 'local' ? profileKey : JSON.stringify([connectionId, profileKey])}\u0000${desktopId}\u0000${commentId}${messageId ? `\u0000${messageId}` : ''}`;
}
export function saveReferenceDraft(draft: ReferenceDraft): Promise<void> {
  const { screenshot, ...data } = draft;
  const frozen = structuredClone(data);
  const metadata = screenshot ? structuredClone(screenshot.metadata) : undefined;
  const next = writes.catch(() => undefined).then(async () => {
    // PNG bytes avoid WebKit's file-backed Blob storage path. No base64 growth,
    // and the image stays in the same transaction as its frozen owner/context.
    const stored: StoredReferenceDraft = { ...frozen, ...(screenshot ? {
      screenshot: { metadata: metadata!, bytes: new Uint8Array(await screenshot.blob.arrayBuffer()) },
    } : {}) };
    await transaction<void>('readwrite', (store, done) => { const request = store.put(stored); request.onsuccess = () => done(); });
  }).then(() => {
    recordReferenceDiagnostic({ stage: 'draft-save', status: 'completed', referenceId: frozen.commentId,
      sessionId: frozen.referenceOwner?.sessionId, draftStatus: frozen.status, hasScreenshot: Boolean(screenshot),
      imageBytes: screenshot?.blob.size, hasText: frozen.context.surfaces.some(surface => Boolean(surface.text?.exact)),
      surfaceCount: frozen.context.surfaces.length });
  }).catch(error => {
    recordReferenceDiagnostic({ stage: 'draft-save', status: 'failed', referenceId: frozen.commentId, sessionId: frozen.referenceOwner?.sessionId });
    throw error;
  });
  writes = next;
  return next;
}
export function deleteReferenceDraft(key: string): Promise<void> {
  const next = writes.catch(() => undefined).then(() => transaction<void>('readwrite', (store, done) => { const request = store.delete(key); request.onsuccess = () => done(); }));
  writes = next;
  return next;
}
export function loadReferenceDrafts(desktopId: string, connectionId = 'local', profileKey = window.__WORKBENCH__?.profileKey ?? location.origin): Promise<ReferenceDraft[]> {
  return writes.catch(() => undefined).then(() => transaction<ReferenceDraft[]>('readonly', (store, done) => {
    const request = store.getAll();
    request.onsuccess = () => done((request.result as StoredReferenceDraft[]).filter(item => item.desktopId === desktopId &&
      (item.key === draftKey(desktopId, item.commentId, undefined, connectionId, profileKey) || item.key.startsWith(`${draftKey(desktopId, item.commentId, undefined, connectionId, profileKey)}\u0000`)))
      .map(item => ({ ...item, screenshot: item.screenshot && 'bytes' in item.screenshot
        ? { metadata: item.screenshot.metadata, blob: new Blob([new Uint8Array(item.screenshot.bytes)], { type: item.screenshot.metadata.source === 'native' ? 'image/jpeg' : 'image/png' }) }
        : item.screenshot })));
  }));
}

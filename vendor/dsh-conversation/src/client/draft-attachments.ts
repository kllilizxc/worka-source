import { en, type ConversationKey } from './locales';
import type { SessionInput, DraftAttachmentId } from './contract/input'
import { nativeConnectionId } from './storage-scope'

/** Bytes belong to the native composer. Object URLs and host upload receipts never persist. */
export interface StoredDraftAttachment {
  readonly id: DraftAttachmentId
  readonly kind: 'image' | 'file'
  readonly file: File
}
export type AttachmentDraftConflict = { id: string; revision: string; attachments: readonly StoredDraftAttachment[] }
export interface DraftAttachmentStorage {
  hasAnyExcept?(excludeSessionId: string): Promise<boolean>
  listConflicts?(sessionId: string): Promise<readonly AttachmentDraftConflict[]>
  removeConflict?(sessionId: string, id: string, revision: string): Promise<void>
  read(sessionId: string): Promise<readonly StoredDraftAttachment[]>
  write(sessionId: string, attachments: readonly StoredDraftAttachment[]): Promise<void>
}

/** Reserve ordering synchronously across shell lifetimes; one session never waits on another. */
export function orderedDraftAttachmentStorage(storage: DraftAttachmentStorage): DraftAttachmentStorage {
  const tails = new Map<string, Promise<void>>()
  const enqueue = <T>(sessionId: string, operation: () => Promise<T>): Promise<T> => {
    const result = (tails.get(sessionId) ?? Promise.resolve()).then(operation)
    const settled = result.then(() => {}, () => {})
    tails.set(sessionId, settled)
    void settled.then(() => { if (tails.get(sessionId) === settled) tails.delete(sessionId) })
    return result
  }
  return {
    ...(storage.hasAnyExcept ? { hasAnyExcept: (excludeId: string) => storage.hasAnyExcept!(excludeId) } : {}),
    ...(storage.listConflicts ? { listConflicts: (id: string) => enqueue(id, () => storage.listConflicts!(id)) } : {}),
    ...(storage.removeConflict ? { removeConflict: (id: string, key: string, revision: string) => enqueue(id, () => storage.removeConflict!(id, key, revision)) } : {}),
    read: id => enqueue(id, () => storage.read(id)),
    write: (id, attachments) => {
      const snapshot = attachments.map(item => ({ ...item }))
      return enqueue(id, () => storage.write(id, snapshot))
    },
  }
}

export class DraftAttachmentConflictError extends Error {
  readonly code = 'draft.attachmentsConflict' as const
  constructor() { super(en['draft.attachmentsConflict']) }
}
type AttachmentRecord = { version: 2; revision: string; attachments: readonly StoredDraftAttachment[] }
const validAttachments = (value: unknown): value is StoredDraftAttachment[] => Array.isArray(value)
  && value.every(item => item && typeof item.id === 'string'
    && (item.kind === 'image' || item.kind === 'file') && item.file instanceof File)
function attachmentRecord(value: unknown): AttachmentRecord | undefined {
  if (value === undefined || validAttachments(value)) return undefined
  const record = value as AttachmentRecord
  if (!record || record.version !== 2 || typeof record.revision !== 'string' || !record.revision
    || !validAttachments(record.attachments)) throw new Error('Invalid saved attachment draft')
  return record
}

export function browserDraftAttachmentStorage(connectionId = nativeConnectionId()): DraftAttachmentStorage {
  // Each window remembers what it read. IDB read/check/write is one transaction,
  // so another window cannot win between the revision check and the write.
  const INITIAL_EMPTY = '__initial_empty__'
  const dbName = 'worka-native-composer-drafts' + (connectionId === 'local' ? '' : `:${encodeURIComponent(connectionId)}`)
  const revisions = new Map<string, string>()
  const conflictIds = new Map<string, string>()
  const transact = <T>(action: (store: IDBObjectStore, result: (value: T) => void, fail: (error: Error) => void) => void, mode: IDBTransactionMode = 'readwrite'): Promise<T> => new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') { reject(new Error('IndexedDB unavailable')); return }
    const open = indexedDB.open(dbName, 2)
    let settled = false, value: T
    let transaction: IDBTransaction | undefined
    const timeout = setTimeout(() => { fail(new Error('Draft storage timed out')) }, 10_000)
    const fail = (error: Error) => {
      if (!settled) { settled = true; clearTimeout(timeout); reject(error); transaction?.abort() }
    }
    open.onupgradeneeded = () => {
      if (!open.result.objectStoreNames.contains('attachments')) open.result.createObjectStore('attachments')
    }
    open.onerror = () => fail(open.error ?? new Error('Draft storage unavailable'))
    open.onblocked = () => fail(new Error('Draft storage blocked'))
    open.onsuccess = () => {
      const db = open.result
      if (settled) { db.close(); return }
      try {
        const tx = db.transaction('attachments', mode)
        transaction = tx
        tx.oncomplete = () => { db.close(); if (!settled) { settled = true; clearTimeout(timeout); resolve(value) } }
        tx.onabort = tx.onerror = () => { db.close(); if (!settled) { settled = true; clearTimeout(timeout); reject(tx.error ?? new Error('Draft storage aborted')) } }
        action(tx.objectStore('attachments'), result => { value = result }, fail)
      } catch (error) { db.close(); fail(error instanceof Error ? error : new Error(String(error))) }
    }
  })
  return {
    async hasAnyExcept(excludeSessionId) {
      if (typeof indexedDB === 'undefined') return false
      if (typeof indexedDB.databases === 'function') {
        try {
          const databases = await indexedDB.databases()
          if (!databases.some(entry => entry.name === dbName)) return false
        } catch { /* Proceed to direct readonly cursor check if enumeration fails. */ }
      }
      return transact<boolean>((store, result, fail) => {
        const request = store.openCursor()
        request.onsuccess = () => {
          try {
            const cursor = request.result
            if (!cursor) { result(false); return }
            const key = cursor.key
            const excluded = key === excludeSessionId || (Array.isArray(key) && key[0] === excludeSessionId)
            if (!excluded) {
              const record = attachmentRecord(cursor.value)
              const list = record ? record.attachments : Array.isArray(cursor.value) ? cursor.value : []
              if (list.length > 0) { result(true); return }
            }
            cursor.continue()
          } catch (error) { fail(error as Error) }
        }
      }, 'readonly')
    },
    async read(sessionId) {
      const readonlyResult = await transact<AttachmentRecord | StoredDraftAttachment[] | undefined>((store, result, fail) => {
        const request = store.get(sessionId)
        request.onsuccess = () => {
          try {
            if (request.result === undefined) { result(undefined); return }
            const record = attachmentRecord(request.result)
            result(record ?? (request.result as StoredDraftAttachment[]))
          } catch (error) { fail(error as Error) }
        }
      }, 'readonly')
      if (readonlyResult === undefined) {
        revisions.set(sessionId, INITIAL_EMPTY)
        conflictIds.delete(sessionId)
        return []
      }
      if (!Array.isArray(readonlyResult)) {
        revisions.set(sessionId, readonlyResult.revision)
        conflictIds.delete(sessionId)
        return readonlyResult.attachments
      }
      const record = await transact<AttachmentRecord>((store, result, fail) => {
        const request = store.get(sessionId)
        request.onsuccess = () => {
          try {
            let record = attachmentRecord(request.result)
            if (!record) {
              record = { version: 2, revision: crypto.randomUUID(), attachments: request.result ?? [] }
              store.put(record, sessionId)
            }
            result(record)
          } catch (error) { fail(error as Error) }
        }
      })
      revisions.set(sessionId, record.revision)
      conflictIds.delete(sessionId)
      return record.attachments
    },
    async listConflicts(sessionId) {
      return transact<AttachmentDraftConflict[]>((store, result, fail) => {
        const rows: AttachmentDraftConflict[] = []
        const request = store.openCursor(IDBKeyRange.bound([sessionId], [sessionId, []]))
        request.onsuccess = () => {
          try {
            const cursor = request.result
            if (!cursor) { result(rows); return }
            const record = attachmentRecord(cursor.value)
            const key = cursor.key
            if (!record || !Array.isArray(key) || key[0] !== sessionId || typeof key[1] !== 'string') throw new Error('Invalid conflict draft')
            rows.push({ id: key[1], revision: record.revision, attachments: record.attachments })
            cursor.continue()
          } catch (error) { fail(error as Error) }
        }
      })
    },
    async removeConflict(sessionId, id, revision) {
      await transact<void>((store, result, fail) => {
        const key = [sessionId, id], request = store.get(key)
        request.onsuccess = () => {
          try {
            if (request.result === undefined) { result(undefined); return }
            if (attachmentRecord(request.result)?.revision !== revision) throw Object.assign(new Error(en['draft.attachmentsChanged']), { code: 'draft.attachmentsChanged' as const })
            store.delete(key)
            result(undefined)
          } catch (error) { fail(error as Error) }
        }
      })
    },
    async write(sessionId, attachments) {
      const expected = revisions.get(sessionId)
      if (!expected) throw Object.assign(new Error(en['draft.attachmentsUnread']), { code: 'draft.attachmentsUnread' as const })
      const revision = crypto.randomUUID()
      const accepted = await transact<boolean>((store, result, fail) => {
        const request = store.get(sessionId)
        request.onsuccess = () => {
          try {
            const current = request.result === undefined ? INITIAL_EMPTY : attachmentRecord(request.result)?.revision
            if (current !== expected) {
              const id = conflictIds.get(sessionId) ?? crypto.randomUUID()
              conflictIds.set(sessionId, id)
              // Array keys cannot collide with a canonical string session key.
              // Commit these bytes before reporting the conflict, including on teardown.
              store.put({ version: 2, revision, attachments }, [sessionId, id])
              result(false)
              return
            }
            // Empty drafts retain a revision tombstone: delete/recreate cannot
            // make an old window appear current again.
            store.put({ version: 2, revision, attachments }, sessionId)
            result(true)
          } catch (error) { fail(error as Error) }
        }
      })
      if (!accepted) throw new DraftAttachmentConflictError()
      revisions.set(sessionId, revision)
    },
  }
}

/** One session rail; teardown releases memory without erasing its saved draft. */
export function bindAttachmentDraft(options: {
  sessionId: string
  t?: (key: ConversationKey) => string
  input: SessionInput
  storage: DraftAttachmentStorage
  resolve(ids: readonly DraftAttachmentId[]): readonly StoredDraftAttachment[]
  restore(attachments: readonly StoredDraftAttachment[]): readonly DraftAttachmentId[]
  release(ids: readonly DraftAttachmentId[]): void
}): { ready: Promise<void>; readonly saving: boolean; flush(): Promise<void>; dispose(): void } {
  const { input, storage, sessionId } = options
  let stopped = false
  let unsubscribe = () => {}
  let pendingWrites = 0
  let latestWrite = Promise.resolve()
  let previous: readonly DraftAttachmentId[] | undefined
  let warned = false
  const warn = (error?: unknown) => {
    if (!stopped && !warned) {
      warned = true
      const key = error instanceof DraftAttachmentConflictError ? error.code : 'draft.attachmentsSaveFailed'
      input.notify('error', options.t?.(key) ?? en[key])
    }
  }
  const save = () => {
    const ids = input.state.getSnapshot().attachmentIds
    if (previous && ids.length === previous.length && ids.every((id, i) => id === previous![i])) return
    previous = [...ids]
    const attachments = options.resolve(ids).map(({ id, kind, file }) => ({ id, kind, file }))
    if (attachments.length !== ids.length) { warn(); return }
    // Snapshot bytes now; removal/session teardown may release registry entries before this write.
    pendingWrites++
    latestWrite = storage.write(sessionId, attachments)
    void latestWrite.then(() => { warned = false }, warn)
      .finally(() => { pendingWrites-- })
  }
  const ready = storage.read(sessionId).then(attachments => {
    if (stopped) return
    const existing = new Set(input.state.getSnapshot().attachmentIds)
    const ids = options.restore(attachments.filter(item => !existing.has(item.id)))
    if (!input.addAttachments(ids)) { options.release(ids); throw new Error('Draft restore refused') }
    const current = input.state.getSnapshot().attachmentIds
    // Merely opening a second window must not claim a new revision.
    if (current.length === attachments.length && current.every((id, i) => id === attachments[i]!.id)) previous = [...current]
    unsubscribe = input.state.subscribe(save)
    save()
  }).catch(() => {
    warn()
    if (!stopped) {
      // Do not overwrite an unread saved draft until the user changes the current rail.
      previous = [...input.state.getSnapshot().attachmentIds]
      unsubscribe = input.state.subscribe(save)
    }
  })
  return { ready, get saving() { return pendingWrites > 0 },
    flush: () => latestWrite,
    dispose() { stopped = true; unsubscribe() } }
}

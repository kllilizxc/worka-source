import { en, type ConversationKey } from './locales';
import { draftStoragePrefix, nativeConnectionId, scopedDraftStorage } from './storage-scope'
/** Versioned, recoverable text persistence; the native editor remains the owner of live input. */
export type TextDraftBackup = { version: 1; id: string; sessionId: string; revision: string; text: string; updatedAt: number }
type Canonical = Record<string, unknown> & { draft?: string; view?: string | null; workaDraftRevision?: string }
export type DraftLock = (name: string, write: () => void) => Promise<void>
const prefix = (sessionId: string) => `worka.conversation.text-draft.v1:${encodeURIComponent(sessionId)}:`
const primary = (sessionId: string) => `dsh.conversation.${sessionId}`
const revisionOf = (value: Canonical) => JSON.stringify([value.workaDraftRevision ?? null, value.draft ?? ''])
function read(storage: Storage, sessionId: string): Canonical {
  const value: unknown = JSON.parse(storage.getItem(primary(sessionId)) ?? '{}')
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || ('draft' in value && typeof value.draft !== 'string')) throw Object.assign(new Error(en['draft.textRecordUnreadable']), { code: 'draft.textRecordUnreadable' as const })
  return value as Canonical
}

export class TextDraftPersistence {
  private writers = new Map<string, TextDraftWriter>()
  constructor(readonly storage: Storage, readonly lock?: DraftLock) {}
  writer(sessionId: string) {
    let writer = this.writers.get(sessionId)
    if (!writer) { writer = new TextDraftWriter(this, sessionId); this.writers.set(sessionId, writer) }
    return writer
  }
  backups(sessionId: string): TextDraftBackup[] {
    let current: Canonical | undefined
    try { current = read(this.storage, sessionId) } catch { /* Preserve recoverable copies even if the primary record is corrupt. */ }
    const rows: TextDraftBackup[] = []
    for (let index = 0; index < this.storage.length; index++) {
      const key = this.storage.key(index)
      if (!key?.startsWith(prefix(sessionId))) continue
      const value = JSON.parse(this.storage.getItem(key) ?? 'null') as TextDraftBackup | null
      if (!value || value.version !== 1 || value.sessionId !== sessionId || typeof value.id !== 'string'
        || typeof value.revision !== 'string' || typeof value.text !== 'string'
        || typeof value.updatedAt !== 'number' || key !== prefix(sessionId) + value.id) throw Object.assign(new Error(en['draft.textBackupUnreadable']), { code: 'draft.textBackupUnreadable' as const })
      // The normal current copy is not a conflict. Empty copies record a clear
      // and must not offer a stale nonempty draft again.
      if (value.text && (current?.workaDraftRevision !== value.revision || current.draft !== value.text)) rows.push(value)
    }
    return rows.sort((a, b) => b.updatedAt - a.updatedAt)
  }
  async discard(sessionId: string, id: string, revision: string) {
    // Do not implement an unsafe read/delete race on browsers without Web Locks.
    if (!this.lock) throw Object.assign(new Error(en['draft.locksRequired']), { code: 'draft.locksRequired' as const })
    await this.lock(primary(sessionId), () => {
      const key = prefix(sessionId) + id, value = JSON.parse(this.storage.getItem(key) ?? 'null') as TextDraftBackup | null
      if (!value) return
      if (value.sessionId !== sessionId || value.revision !== revision) throw Object.assign(new Error(en['draft.textBackupChanged']), { code: 'draft.textBackupChanged' as const })
      this.storage.removeItem(key)
    })
  }
}

export class TextDraftWriter {
  private expected: string | undefined
  private tail = Promise.resolve()
  private latestWrite = this.tail
  private pending = 0
  private readonly id = crypto.randomUUID()
  text = ''
  view: string | null = null
  error: ConversationKey | '' = ''
  constructor(private owner: TextDraftPersistence, private sessionId: string) {
    try {
      const current = read(owner.storage, sessionId)
      this.expected = revisionOf(current)
      this.text = current.draft ?? ''
      this.view = typeof current.view === 'string' ? current.view : null
    } catch { this.error = 'draft.textReadFailed' }
  }
  get saving() { return this.pending > 0 }
  /** Settle the current mirror without starting another write. */
  flush(): Promise<void> { return this.latestWrite }
  write(text: string, view = this.view, viewRequest?: unknown): Promise<void> {
    this.text = text; this.view = view; this.pending++
    const save = async () => {
      let durable = false
      const operation = () => {
        const revision = crypto.randomUUID()
        const backup: TextDraftBackup = { version: 1, id: this.id, sessionId: this.sessionId, revision, text, updatedAt: Date.now() }
        this.owner.storage.setItem(prefix(this.sessionId) + this.id, JSON.stringify(backup))
        durable = true
        const current = read(this.owner.storage, this.sessionId)
        if (!this.owner.lock || this.expected === undefined || revisionOf(current) !== this.expected) {
          this.error = this.owner.lock
            ? 'draft.textConflict'
            : 'draft.textSyncUnavailable'
          return
        }
        const next = { ...current, draft: text, view, workaDraftRevision: revision,
          ...(viewRequest === undefined ? {} : { viewRequest }) }
        this.owner.storage.setItem(primary(this.sessionId), JSON.stringify(next))
        this.expected = revisionOf(next)
        this.error = ''
        // A normal reopen gets a new writer ID. Retire only the previous
        // canonical mirror after its successor is durable, under the same lock.
        // Otherwise every ordinary reopen would invent a conflict with itself.
        if (current.workaDraftRevision) {
          const keys = Array.from({ length: this.owner.storage.length }, (_, index) => this.owner.storage.key(index))
          for (const key of keys) {
            if (!key?.startsWith(prefix(this.sessionId)) || key === prefix(this.sessionId) + this.id) continue
            try {
              const old = JSON.parse(this.owner.storage.getItem(key) ?? 'null') as TextDraftBackup | null
              if (old?.version === 1 && old.sessionId === this.sessionId
                && old.revision === current.workaDraftRevision && old.text === current.draft) this.owner.storage.removeItem(key)
            } catch { /* A failed cleanup must not invalidate a durable draft. */ }
          }
        }
      }
      try {
        if (this.owner.lock) await this.owner.lock(primary(this.sessionId), operation)
        else operation() // Only the unique recovery key is writable without a shared lock.
      } catch (error) {
        this.error = durable ? 'draft.textPrimaryFailed' : 'draft.textSaveFailed'
        if (!durable) throw error
      }
    }
    const result = this.tail.then(save)
    this.latestWrite = result
    this.tail = result.then(() => {}, () => {})
    void result.then(() => { this.pending-- }, () => { this.pending-- })
    return result
  }
}

let browser: TextDraftPersistence | undefined
let browserStorage: Storage | undefined
let browserConnection: string | undefined
export function browserTextDrafts(): TextDraftPersistence {
  if (typeof localStorage === 'undefined') throw Object.assign(new Error(en['draft.textStorageUnavailable']), { code: 'draft.textStorageUnavailable' as const })
  const connection = nativeConnectionId()
  if (!browser || browserStorage !== localStorage || browserConnection !== connection) {
    const locks = typeof navigator === 'undefined' ? undefined : navigator.locks
    browserStorage = localStorage; browserConnection = connection
    browser = new TextDraftPersistence(scopedDraftStorage(localStorage, connection), locks ? (key, write) => locks.request(draftStoragePrefix(connection) + key, write) : undefined)
  }
  return browser
}

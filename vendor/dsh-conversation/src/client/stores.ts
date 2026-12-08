/** Per-session Conversation store shared by the shell body and header. */
import { defineStore, type EngineStoreHandle } from '@deepseek-ai/dsh-client-store'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { ConversationStoreState } from './contract/views.ts'
import { browserTextDrafts } from './text-drafts'

const CONVERSATION_STORE_KEY = 'dsh.conversation'

/** Read the same recoverable text owner before a Session's React view mounts. */
export function readConversationDraft(sessionId: SessionId): string {
  try { return browserTextDrafts().writer(sessionId).text }
  catch { return '' }
}

/** Declared write set for the Conversation shell. */
type ConversationActions = {
  setDraft: (draft: ConversationStoreState, text: string) => void
  setView: (draft: ConversationStoreState, view: string) => void
  openView: (draft: ConversationStoreState, view: string, focus: string) => void
  completeViewRequest: (draft: ConversationStoreState) => void
}

/**
 * Declare per-session draft persistence and View selection.
 * @returns the store handle.
 */
export function createConversationStore(): EngineStoreHandle<ConversationStoreState, ConversationActions> {
  const handle = defineStore({
    init: (): ConversationStoreState => ({ draft: '', view: null, viewRequest: null }),
    actions: {
      setDraft: (d, text: string) => { d.draft = text },
      setView: (d, view: string) => { d.view = view },
      openView: (d, view: string, focus: string) => {
        d.view = view
        d.viewRequest = { view, focus }
      },
      completeViewRequest: (d) => { d.viewRequest = null },
    },
  })
  return { ...handle, create(scopeKey) {
    const instance = handle.create(scopeKey)
    if (!scopeKey) return instance
    try {
      const writer = browserTextDrafts().writer(scopeKey)
      instance.store.update(state => { state.draft = writer.text; state.view = writer.view })
      instance.subscribe(() => {
        const state = instance.getSnapshot()
        void writer.write(state.draft, state.view, state.viewRequest).catch(() => {})
      })
      return { ...instance, clearPersisted: () => { void writer.write('', null, null).catch(() => {}) } }
    } catch { return instance }
  } }
}

/**
 * Read the persisted View preference before the Slot store is materialized.
 * @param sessionId - Session-scoped persistence suffix.
 * @returns the preferred View id, or null when storage has no usable value.
 */
export function readConversationViewPreference(sessionId: SessionId): string | null {
  if (typeof localStorage === 'undefined') return null
  try {
    const raw = browserTextDrafts().storage.getItem(`${CONVERSATION_STORE_KEY}.${sessionId}`)
    if (raw === null) return null
    const stored: unknown = JSON.parse(raw)
    if (typeof stored !== 'object' || stored === null || !('view' in stored)) return null
    return typeof stored.view === 'string' ? stored.view : null
  } catch {
    return null
  }
}

/** Explicit durability checkpoint before dropping a failed-send recovery record. */
export async function checkpointConversationDraft(sessionId: string, text: string): Promise<void> {
  await browserTextDrafts().writer(sessionId).write(text)
}

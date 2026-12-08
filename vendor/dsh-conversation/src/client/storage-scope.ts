import { en } from './locales';
/** Immutable document identity supplied by the shell, never an authentication credential. */
const identities = new WeakMap<object, string>()
export function nativeConnectionId(): string {
  if (typeof window === 'undefined') return 'local'
  const existing = identities.get(window)
  if (existing) return existing
  const values = new URLSearchParams(window.location?.search ?? '').getAll('workaConnection')
  if (values.length > 1 || values.length === 1 && !/^[A-Za-z0-9._-]{1,128}$/.test(values[0]!)) throw Object.assign(new Error(en['draft.connectionInvalid']), { code: 'draft.connectionInvalid' as const })
  const isNamed = typeof window.name === 'string' && window.name.startsWith('worka-native:')
  const named = isNamed ? /^worka-native:([A-Za-z0-9._-]{1,128})\|(?:en|zh)\|(?:0|1(?::[a-z0-9][a-z0-9-]{0,63})?)$/.exec(window.name)?.[1] : undefined
  if (isNamed && named === undefined || named !== undefined && values[0] !== undefined && named !== values[0]) throw Object.assign(new Error(en['draft.connectionMismatch']), { code: 'draft.connectionMismatch' as const })
  const identity = values[0] ?? named ?? 'local'
  identities.set(window, identity)
  return identity
}

export function draftStoragePrefix(connectionId: string): string {
  return connectionId === 'local' ? '' : `worka.connection.${encodeURIComponent(connectionId)}:`
}

/** A private persistence port, not a replacement for the browser's Storage object. */
export function scopedDraftStorage(storage: Storage, connectionId: string): Storage {
  const prefix = draftStoragePrefix(connectionId)
  if (!prefix) return storage
  const keys = () => Array.from({ length: storage.length }, (_, i) => storage.key(i)).filter((key): key is string => key?.startsWith(prefix) === true)
  return {
    get length() { return keys().length },
    key: index => keys()[index]?.slice(prefix.length) ?? null,
    getItem: key => storage.getItem(prefix + key),
    setItem: (key, value) => storage.setItem(prefix + key, value),
    removeItem: key => storage.removeItem(prefix + key),
    clear: () => { for (const key of keys()) storage.removeItem(key) },
  }
}

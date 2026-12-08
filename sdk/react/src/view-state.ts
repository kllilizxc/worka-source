import { useCallback, useContext, useSyncExternalStore } from 'react';
import type { IframeRuntimeBridge, JsonValue } from '@dsh-workbench/runtime/view';
import { notifyListeners } from '@dsh-workbench/runtime/view';
import { FrontendBridgeContext } from './frontend-lifecycle';

/** Shared with the host frame; the host enforces the same limits. */
export const VIEW_STATE_LIMITS = Object.freeze({ keys: 64, keyLength: 128, bytes: 64 * 1024 });

type Values = Record<string, JsonValue>;

/**
 * Per-viewer UI memory (selected tab, open item, filters). It is not business
 * state: no revision, no action, nothing shared with other viewers or Agents.
 * The host persists it for this note in the viewer's own browser profile.
 */
class ViewStateStore {
  private values: Values = {};
  private loaded = false;
  private loading?: Promise<void>;
  private listeners = new Set<() => void>();
  private pending?: ReturnType<typeof setTimeout>;
  constructor(private bridge?: IframeRuntimeBridge) {}

  private load() {
    if (this.loaded || this.loading || !this.bridge) return;
    this.loading = this.bridge.request<Values | null>('ui.viewStateGet', {}).then(stored => {
      // Local writes made before the first read win over the stored copy.
      if (stored && typeof stored === 'object' && !Array.isArray(stored)) this.values = { ...stored, ...this.values };
    }, () => undefined).finally(() => { this.loaded = true; notifyListeners(this.listeners); });
  }
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    this.load();
    return () => { this.listeners.delete(listener); };
  };
  get = (key: string): JsonValue | undefined => this.values[key];
  get ready() { return this.loaded || !this.bridge; }
  set(key: string, value: JsonValue | undefined) {
    checkKey(key);
    const next = { ...this.values };
    if (value === undefined) delete next[key]; else next[key] = structuredClone(value);
    if (Object.keys(next).length > VIEW_STATE_LIMITS.keys) throw new Error(`View state keeps at most ${VIEW_STATE_LIMITS.keys} keys per note`);
    if (new TextEncoder().encode(JSON.stringify(next)).byteLength > VIEW_STATE_LIMITS.bytes) throw new Error('View state exceeds 64 KiB; keep only selections and filters here');
    this.values = next;
    notifyListeners(this.listeners);
    this.persist();
  }
  private persist() {
    if (!this.bridge) return;
    // Coalesce rapid changes such as typing into a filter.
    if (this.pending) clearTimeout(this.pending);
    this.pending = setTimeout(() => {
      this.pending = undefined;
      void this.bridge!.request('ui.viewStateSet', { values: this.values }).catch(() => undefined);
    }, 150);
  }
}

function checkKey(key: string) {
  if (typeof key !== 'string' || !key || key.length > VIEW_STATE_LIMITS.keyLength) throw new Error('View state needs a stable key of at most 128 characters');
}

const stores = new WeakMap<object, ViewStateStore>();
const detached = new ViewStateStore();
function storeFor(bridge: IframeRuntimeBridge | undefined) {
  if (!bridge) return detached;
  let store = stores.get(bridge);
  if (!store) stores.set(bridge, store = new ViewStateStore(bridge));
  return store;
}

/**
 * `const [tab, setTab] = useViewState('tab', 'cards')`. Like `useState`, but
 * the value survives reloads and collapsing the note, for this viewer only.
 * Values must be JSON; `ready` is false until the stored copy has loaded.
 */
type Widen<T> = T extends string ? string : T extends number ? number : T extends boolean ? boolean : T;
export function useViewState<const I extends JsonValue, T extends JsonValue = Widen<I>>(key: string, initial: I): [T, (next: T | ((previous: T) => T)) => void, { ready: boolean }] {
  checkKey(key);
  const store = storeFor(useContext(FrontendBridgeContext));
  const read = useCallback(() => store.get(key), [store, key]);
  const stored = useSyncExternalStore(store.subscribe, read, read) as T | undefined;
  const value = stored === undefined ? initial as unknown as T : stored;
  const set = useCallback((next: T | ((previous: T) => T)) => {
    const current = (store.get(key) as T | undefined) ?? initial as unknown as T;
    store.set(key, typeof next === 'function' ? (next as (previous: T) => T)(current) : next);
    // `initial` is a default, not a dependency: changing it never resets a stored choice.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [store, key]);
  return [value, set, { ready: store.ready }];
}

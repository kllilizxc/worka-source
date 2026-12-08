import { useCallback, useEffect, useMemo, useSyncExternalStore } from 'react';
import { canonical } from '../resources/types';
import type { WorkbenchClient } from './api';
import { useWorkbenchClient } from './connection-context';
import { ownerOpeningCompactPicture, updateOpeningHintCookie } from './owner-opening';
import { useTheme } from './themes';
import { useWorkbenchOnline } from './use-workbench-availability';
import { isNoteRuntimeBrokerWarm, waitForHomeConversationSettled, waitForInitialDesktopQuiet } from './note-runtime-broker';
import { frontendAdmission } from './frontend-admission';

export type SnapshotArea = { x: number; y: number; width: number; height: number };
export type NoteSnapshot = { image: Blob; width: number; height: number; hot: SnapshotArea[]; bare: boolean; savedAt: number };
type Address = { key: string; client: Pick<WorkbenchClient, 'getContentIdentity' | 'getDesktopId' | 'transport'>; desktopId: string; noteId: string; theme: string; colorScheme: 'light' | 'dark' };
const OWNER_CACHE_PREFIX = 'worka-snapshot-owner-v1:';
const rememberedOwners = new Map<string, [string, string, string]>();

function ownerCacheScope(): string {
  const profile = typeof window !== 'undefined' ? window.__WORKBENCH__?.profileKey : undefined;
  return profile ? `profile:${profile}` : 'default';
}

function readRememberedOwner(scope: string): [string, string, string] | undefined {
  const mem = rememberedOwners.get(scope);
  if (mem) return mem;
  if (typeof localStorage === 'undefined') return undefined;
  try {
    const raw = localStorage.getItem(OWNER_CACHE_PREFIX + scope);
    if (!raw) return undefined;
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.length === 3 && parsed.every(item => typeof item === 'string')) {
      const tuple: [string, string, string] = [parsed[0], parsed[1], parsed[2]];
      rememberedOwners.set(scope, tuple);
      return tuple;
    }
  } catch { /* ignore storage restrictions */ }
  return undefined;
}

function writeRememberedOwner(scope: string, owner: [string, string, string]) {
  const prev = rememberedOwners.get(scope);
  if (prev && prev[0] === owner[0] && prev[1] === owner[1] && prev[2] === owner[2]) return;
  rememberedOwners.set(scope, owner);
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(OWNER_CACHE_PREFIX + scope, JSON.stringify(owner));
  } catch { /* ignore quota/privacy errors */ }
}

/** The memory key keeps distinct authenticated connections apart; the host stores one image per note and theme. */
export function noteSnapshotAddress(client: Pick<WorkbenchClient, 'getContentIdentity' | 'getDesktopId' | 'transport'>, noteId: string, theme: string | undefined, colorScheme?: 'light' | 'dark') {
  const identity = client.getContentIdentity(), desktopId = client.getDesktopId(), profile = window.__WORKBENCH__?.profileKey;
  const scope = ownerCacheScope();
  let owner: [string, string, string] | ['profile', string] | undefined;
  if (identity) {
    owner = [identity.sourceId, identity.instanceId, identity.accountId];
    writeRememberedOwner(scope, owner);
  } else {
    owner = readRememberedOwner(scope) ?? (profile ? ['profile', profile] : undefined);
  }
  if (!owner || !desktopId || !theme) return;
  const scheme = colorScheme ?? (theme.startsWith('dark') ? 'dark' : 'light');
  return { key: canonical([...owner, desktopId, noteId, theme]), client, desktopId, noteId, theme, colorScheme: scheme };
}
const predecodedBitmaps = new WeakMap<Blob, Promise<ImageBitmap>>();

function prewarmBlobDecode(blob: Blob, url?: string) {
  if (typeof createImageBitmap === 'function' && !predecodedBitmaps.has(blob)) {
    const p = createImageBitmap(blob).catch(err => {
      predecodedBitmaps.delete(blob);
      throw err;
    });
    // Prevent unhandled rejection if never consumed.
    void p.catch(() => {});
    predecodedBitmaps.set(blob, p);
  }
  if (url && typeof Image === 'function') {
    try {
      const img = new Image();
      img.decoding = 'async';
      img.src = url;
      void img.decode?.().catch(() => {});
    } catch { /* ignore non-browser test environments */ }
  }
}

/** Consume a pre-decoded ImageBitmap if warmed in client cache, otherwise decode fresh. */
export function decodeSnapshotBlobBitmap(blob: Blob): Promise<ImageBitmap> {
  const warmed = predecodedBitmaps.get(blob);
  if (warmed) {
    predecodedBitmaps.delete(blob);
    return warmed;
  }
  return createImageBitmap(blob);
}

type SnapshotEntry = { snapshot: NoteSnapshot | undefined; readonly url: string | undefined; revoke(): void };
function createSnapshotEntry(snapshot: NoteSnapshot | undefined, eagerDecode = false): SnapshotEntry {
  let objectUrl: string | undefined;
  if (snapshot && eagerDecode) {
    if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
      try { objectUrl = URL.createObjectURL(snapshot.image); } catch { objectUrl = undefined; }
    }
    prewarmBlobDecode(snapshot.image, objectUrl);
  } else if (snapshot) {
    prewarmBlobDecode(snapshot.image);
  }
  return {
    snapshot,
    get url() {
      if (!snapshot) return undefined;
      if (!objectUrl) {
        objectUrl = URL.createObjectURL(snapshot.image);
        prewarmBlobDecode(snapshot.image, objectUrl);
      }
      return objectUrl;
    },
    revoke() {
      const warm = snapshot ? predecodedBitmaps.get(snapshot.image) : undefined;
      if (warm && snapshot) {
        predecodedBitmaps.delete(snapshot.image);
        void warm.then(bmp => bmp.close(), () => {});
      }
      if (objectUrl) { URL.revokeObjectURL(objectUrl); objectUrl = undefined; }
    },
  };
}
const loaded = new Map<string, SnapshotEntry>();
const reading = new Map<string, Promise<void>>();
type PendingWrite = { done: Promise<void>; next?: () => Promise<void> };
const writing = new Map<string, PendingWrite>();
const localCapture = new Map<string, number>();
const listeners = new Map<string, Set<() => void>>();

const LOCAL_DB_NAME = 'worka-note-snapshots-v1';
const LOCAL_STORE = 'snapshots';
const LOCAL_LIMIT = 96;
type StoredLocalSnapshot = { key: string; image: Blob; width: number; height: number; hot: SnapshotArea[]; bare: boolean; savedAt: number; touchedAt: number };

let sharedDbPromise: Promise<IDBDatabase | undefined> | undefined;

function openLocalSnapshotDb(): Promise<IDBDatabase | undefined> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(undefined);
  if (sharedDbPromise) return sharedDbPromise;
  sharedDbPromise = new Promise(resolve => {
    try {
      const req = indexedDB.open(LOCAL_DB_NAME, 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(LOCAL_STORE)) req.result.createObjectStore(LOCAL_STORE, { keyPath: 'key' });
      };
      req.onsuccess = () => {
        const db = req.result;
        db.onversionchange = () => { db.close(); sharedDbPromise = undefined; };
        db.onclose = () => { sharedDbPromise = undefined; };
        resolve(db);
      };
      req.onerror = req.onblocked = () => { sharedDbPromise = undefined; resolve(undefined); };
    } catch { sharedDbPromise = undefined; resolve(undefined); }
  });
  return sharedDbPromise;
}

let bootPreloadPromise: Promise<void> | undefined;

async function restoreLocalSnapshot(row: StoredLocalSnapshot | undefined) {
  if (!row?.key || !(row.image instanceof Blob) || !(row.width > 0) || !(row.height > 0)) return;
  // IndexedDB can retain Blob metadata after losing the backing file. Probe
  // the last byte without copying every cached picture during startup.
  try {
    if (!(await row.image.slice(-1).arrayBuffer()).byteLength) return;
  } catch { return; }

  const savedAt = row.savedAt || 0;
  const current = loaded.get(row.key)?.snapshot;
  if (current && savedAt <= current.savedAt && !(row.width > 312 && current.width <= 312)) return;
  const snapshot: NoteSnapshot = {
    image: row.image,
    width: row.width,
    height: row.height,
    hot: Array.isArray(row.hot) ? row.hot : [],
    bare: row.bare === true,
    savedAt,
  };
  loaded.get(row.key)?.revoke();
  loaded.set(row.key, createSnapshotEntry(snapshot, true));
  updateOpeningHintCookie({ warm: true });
  for (const listener of listeners.get(row.key) ?? []) listener();
}

function preloadAllLocalSnapshots(): Promise<void> {
  if (bootPreloadPromise) return bootPreloadPromise;
  if (typeof indexedDB === 'undefined') return Promise.resolve();
  bootPreloadPromise = (async () => {
    const db = await openLocalSnapshotDb();
    if (!db) return;
    const rows = await new Promise<StoredLocalSnapshot[]>(resolve => {
      try {
        const tx = db.transaction(LOCAL_STORE, 'readonly');
        const req = tx.objectStore(LOCAL_STORE).getAll();
        req.onsuccess = () => resolve((req.result as StoredLocalSnapshot[] | undefined) ?? []);
        req.onerror = () => resolve([]);
      } catch { resolve([]); }
    });
    await Promise.all(rows.map(restoreLocalSnapshot));
  })();
  return bootPreloadPromise;
}

if (typeof window !== 'undefined' && typeof indexedDB !== 'undefined') {
  void preloadAllLocalSnapshots();
}

async function loadLocalSnapshot(key: string): Promise<void> {
  await preloadAllLocalSnapshots();
  if (loaded.get(key)?.snapshot) return;
  const db = await openLocalSnapshotDb();
  if (!db) return;
  const row = await new Promise<StoredLocalSnapshot | undefined>(resolve => {
    try {
      const tx = db.transaction(LOCAL_STORE, 'readonly');
      const req = tx.objectStore(LOCAL_STORE).get(key);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(undefined);
    } catch { resolve(undefined); }
  });
  await restoreLocalSnapshot(row);
}

async function writeLocalSnapshot(key: string, snapshot: NoteSnapshot): Promise<void> {
  const db = await openLocalSnapshotDb();
  if (!db) return;
  await new Promise<void>(resolve => {
    try {
      const tx = db.transaction(LOCAL_STORE, 'readwrite');
      const store = tx.objectStore(LOCAL_STORE);
      store.put({ key, ...snapshot, touchedAt: Date.now() } satisfies StoredLocalSnapshot);
      const all = store.getAll();
      all.onsuccess = () => {
        const rows = (all.result as StoredLocalSnapshot[] | undefined) ?? [];
        if (rows.length > LOCAL_LIMIT) {
          rows.sort((a, b) => (a.touchedAt || 0) - (b.touchedAt || 0));
          for (const stale of rows.slice(0, rows.length - LOCAL_LIMIT)) store.delete(stale.key);
        }
      };
      tx.oncomplete = tx.onabort = tx.onerror = () => resolve();
    } catch { resolve(); }
  });
}

function publish(address: string, snapshot: NoteSnapshot | undefined) {
  loaded.get(address)?.revoke();
  loaded.set(address, createSnapshotEntry(snapshot, true));
  if (snapshot) {
    updateOpeningHintCookie({ warm: true });
    void writeLocalSnapshot(address, snapshot);
  }
  for (const listener of listeners.get(address) ?? []) listener();
}
function endpoint(address: Address) { return `note-pictures?${new URLSearchParams({ noteId: address.noteId, theme: address.theme })}`; }
function headers(address: Address): Record<string, string> { const token = address.client.transport.token?.(); return token ? { 'x-workbench-token': token } : {}; }
function base64ToBlob(base64: string, mime = 'image/png'): Blob {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type: mime === 'image/webp' ? 'image/webp' : 'image/png' });
}

type PendingBatch = {
  client: Address['client'];
  theme: string;
  items: { address: Address; resolve: () => void }[];
};
const pendingBatches = new Map<string, PendingBatch>();

function mobileOwnerSnapshots(): boolean {
  return typeof window !== 'undefined' && window.__WORKBENCH__?.remoteOwner === true
    && window.matchMedia?.('(max-width: 768px)')?.matches === true;
}

const SNAPSHOT_REQUEST_TIMEOUT_MS = 10_000;

async function fetchWithTimeout(run: (signal: AbortSignal) => Promise<Response>, timeoutMs = SNAPSHOT_REQUEST_TIMEOUT_MS): Promise<Response> {
  const controller = new AbortController();
  let rejectTimeout!: (reason: unknown) => void;
  const timedOut = new Promise<never>((_resolve, reject) => { rejectTimeout = reject; });
  const timer = setTimeout(() => {
    const err = new Error('Snapshot request timed out');
    controller.abort(err);
    rejectTimeout(err);
  }, timeoutMs);
  try {
    return await Promise.race([timedOut, run(controller.signal)]);
  } finally {
    clearTimeout(timer);
  }
}

async function loadSingleSnapshot(address: Address): Promise<void> {
  const { key } = address;
  try {
    const send = () => fetchWithTimeout(signal => address.client.transport.fetch(endpoint(address), { headers: { ...headers(address), accept: 'image/webp,image/png;q=0.8' }, priority: mobileOwnerSnapshots() ? 'low' : 'auto', signal }));
    let response = await send();
    if (response.status === 401 && address.client.transport.refreshSession) { await address.client.transport.refreshSession(); response = await send(); }
    if (!response.ok || response.status === 204) {
      if (response.status === 204 && !loaded.has(key)) publish(key, undefined);
      return;
    }
    const metadata = JSON.parse(decodeURIComponent(response.headers.get('x-worka-picture') ?? ''));
    const image = await response.blob();
    const existing = loaded.get(key)?.snapshot;
    if (!existing || (metadata.capturedAt > existing.savedAt && !(existing.width > 312 && metadata.width <= 312))) {
      publish(key, { image, width: metadata.width, height: metadata.height, hot: metadata.hot, bare: metadata.bare, savedAt: metadata.capturedAt });
    }
  } catch { /* transient error; retried by hook */ }
}

async function flushSnapshotChunk(client: Address['client'], theme: string, addresses: Address[]): Promise<void> {
  const anyCached = addresses.some(a => Boolean(loaded.get(a.key)?.snapshot));
  if ((addresses.length === 1 && !anyCached) || typeof client.transport?.url !== 'function' || !client.transport?.token?.()) {
    await Promise.all(addresses.map(loadSingleSnapshot));
    return;
  }
  const mobile = mobileOwnerSnapshots();
  // Desktop snapshots can stand in for the canvas while it hydrates. On a
  // phone the saved image may not match the card, so preserve live admission.
  const remoteHold = typeof window !== 'undefined' && window.__WORKBENCH__?.remoteOwner === true && !mobile;
  let holdReleased = false;
  let previousLimit: number | undefined;
  let holdTimer: ReturnType<typeof setTimeout> | undefined;
  const releaseHold = () => {
    if (!remoteHold || holdReleased) return;
    holdReleased = true;
    clearTimeout(holdTimer);
    if ((frontendAdmission as unknown as { noteInitializingLimit?: number }).noteInitializingLimit === 0) {
      const coarse = typeof window !== 'undefined' && window.matchMedia?.('(pointer: coarse)')?.matches === true;
      frontendAdmission.setNoteInitializingLimit(coarse ? 2 : isNoteRuntimeBrokerWarm() ? 6 : (previousLimit ?? 2));
    }
  };
  if (remoteHold) {
    previousLimit = (frontendAdmission as unknown as { noteInitializingLimit?: number }).noteInitializingLimit;
    if (previousLimit === undefined || previousLimit > 0) {
      frontendAdmission.setNoteInitializingLimit(0);
      holdTimer = setTimeout(releaseHold, 4_000);
    } else {
      holdReleased = true;
    }
  }
  try {
    const knownCapturedAt: Record<string, number> = {};
    const knownWidths: Record<string, number> = {};
    let hasKnown = false;
    for (const a of addresses) {
      const cached = loaded.get(a.key)?.snapshot;
      if (cached) {
        knownCapturedAt[a.noteId] = cached.savedAt;
        knownWidths[a.noteId] = cached.width;
        hasKnown = true;
      }
    }
    const send = () => fetchWithTimeout(signal => {
      const token = client.transport.token?.();
      return fetch(client.transport.url('note-pictures/batch'), {
        method: 'POST',
        credentials: 'same-origin',
        priority: mobile || hasKnown ? 'low' : 'high',
        signal,
        headers: {
          'content-type': 'application/json',
          ...(token ? { 'x-workbench-token': token } : {}),
        },
        body: JSON.stringify({
          noteIds: addresses.map(a => a.noteId),
          theme,
          ...(hasKnown ? { knownCapturedAt, knownWidths } : {}),
        }),
      } as RequestInit);
    });
    let response = await send();
    if (response.status === 401 && client.transport.refreshSession) {
      await client.transport.refreshSession();
      response = await send();
    }
    if (!response.ok) {
      releaseHold();
      await Promise.all(addresses.map(loadSingleSnapshot));
      return;
    }
    const payload = await response.json() as { data?: { pictures?: Record<string, { metadata?: { width: number; height: number; hot: SnapshotArea[]; bare: boolean; capturedAt: number }; imageBase64?: string; mime?: string; unchanged?: boolean } | null> } };
    const pictures = payload?.data?.pictures;
    if (!pictures || typeof pictures !== 'object') {
      releaseHold();
      await Promise.all(addresses.map(loadSingleSnapshot));
      return;
    }
    const remaining: Address[] = [];
    let anyNullSnapshot = false;
    for (const address of addresses) {
      const existing = loaded.get(address.key)?.snapshot;
      if (!Object.hasOwn(pictures, address.noteId)) {
        if (!loaded.has(address.key)) remaining.push(address);
        continue;
      }
      const entry = pictures[address.noteId];
      if (entry === null) {
        if (!existing) {
          anyNullSnapshot = true;
          publish(address.key, undefined);
        }
      } else if (entry?.unchanged === true) {
        continue;
      } else if (entry && entry.metadata && typeof entry.imageBase64 === 'string') {
        if (!existing || (entry.metadata.capturedAt > existing.savedAt && !(existing.width > 312 && entry.metadata.width <= 312))) {
          const image = base64ToBlob(entry.imageBase64, entry.mime);
          publish(address.key, {
            image,
            width: entry.metadata.width,
            height: entry.metadata.height,
            hot: entry.metadata.hot,
            bare: entry.metadata.bare,
            savedAt: entry.metadata.capturedAt,
          });
        }
      }
    }
    if (remoteHold) {
      // Give the Home Agent an uncontended window before booting background note frames.
      const maxWait = !anyNullSnapshot && remaining.length === 0 ? 14_000 : 4_500;
      clearTimeout(holdTimer);
      holdTimer = setTimeout(releaseHold, maxWait + 500);
      void waitForHomeConversationSettled(maxWait).then(releaseHold);
    } else {
      releaseHold();
    }
    if (remaining.length > 0) await Promise.all(remaining.map(loadSingleSnapshot));
  } catch {
    releaseHold();
    await Promise.all(addresses.map(loadSingleSnapshot));
  }
}

function seedFromOwnerOpening(address: Address | undefined): SnapshotEntry | undefined {
  if (!address || loaded.has(address.key)) return address ? loaded.get(address.key) : undefined;
  const seeded = ownerOpeningCompactPicture(address.desktopId, address.noteId, address.colorScheme);
  if (!seeded) return undefined;
  const snapshot: NoteSnapshot = {
    image: base64ToBlob(seeded.imageBase64, seeded.mime),
    width: seeded.metadata.width,
    height: seeded.metadata.height,
    hot: seeded.metadata.hot,
    bare: seeded.metadata.bare,
    savedAt: seeded.metadata.capturedAt,
  };
  const entry = createSnapshotEntry(snapshot);
  loaded.set(address.key, entry);
  void writeLocalSnapshot(address.key, snapshot);
  return entry;
}

export function loadNoteSnapshot(address: Address, network = true) {
  const { key } = address;
  seedFromOwnerOpening(address);
  if (loaded.has(key) && (!network || (loaded.get(key)?.snapshot?.width ?? 0) > 312 || !address.theme.endsWith(':mobile'))) return Promise.resolve();
  let pending = reading.get(key);
  if (!pending) {
    const enqueueNetwork = () => {
      // Re-check after local IndexedDB preload: if a full-width snapshot was already cached locally,
      // skip blocking startup and revalidate deltas quietly with knownCapturedAt.
      const afterLocal = loaded.get(key)?.snapshot;
      if (afterLocal && (afterLocal.width > 312 || !address.theme.endsWith(':mobile'))) {
        // Schedule low-priority delta check so updated host pictures still sync without blocking boot.
        void waitForInitialDesktopQuiet(4_000).then(() => {
          const batchKey = `${address.client.transport.connectionId ?? 'default'}\0${address.theme}\0revalidate`;
          let batch = pendingBatches.get(batchKey);
          if (!batch) {
            batch = { client: address.client, theme: address.theme, items: [] };
            pendingBatches.set(batchKey, batch);
            queueMicrotask(() => {
              pendingBatches.delete(batchKey);
              const items = batch!.items;
              for (let i = 0; i < items.length; i += 64) {
                const chunk = items.slice(i, i + 64);
                void flushSnapshotChunk(batch!.client, batch!.theme, chunk.map(item => item.address))
                  .finally(() => { for (const item of chunk) item.resolve(); });
              }
            });
          }
          batch.items.push({ address, resolve: () => {} });
        });
        return Promise.resolve();
      }
      const batchKey = `${address.client.transport.connectionId ?? 'default'}\0${address.theme}`;
      let batch = pendingBatches.get(batchKey);
      if (!batch) {
        batch = { client: address.client, theme: address.theme, items: [] };
        pendingBatches.set(batchKey, batch);
        queueMicrotask(() => {
          pendingBatches.delete(batchKey);
          const items = batch!.items;
          const chunks: typeof items[] = [];
          for (let i = 0; i < items.length; i += 64) chunks.push(items.slice(i, i + 64));
          for (const chunk of chunks) {
            void flushSnapshotChunk(batch!.client, batch!.theme, chunk.map(item => item.address))
              .finally(() => { for (const item of chunk) item.resolve(); });
          }
        });
      }
      return new Promise<void>(resolve => { batch!.items.push({ address, resolve }); });
    };
    const localWarm = loadLocalSnapshot(key);
    if (!network) {
      pending = localWarm.finally(() => reading.delete(key));
      reading.set(key, pending);
      return pending;
    }
    pending = localWarm.then(() => enqueueNetwork()).finally(() => reading.delete(key));
    reading.set(key, pending);
  }
  return pending;
}
export function peekNoteSnapshot(address: Address | undefined) {
  return seedFromOwnerOpening(address);
}
export async function saveNoteSnapshot(address: Address, snapshot: Omit<NoteSnapshot, 'savedAt'>, capturedAt: number) {
  const { key } = address; if ((localCapture.get(key) ?? -1) >= capturedAt) return;
  localCapture.set(key, capturedAt);
  publish(key, { ...snapshot, savedAt: capturedAt });
  const metadata = { width: snapshot.width, height: snapshot.height, hot: snapshot.hot, bare: snapshot.bare, capturedAt };
  // Only the newest waiting image is useful once the in-flight upload finishes.
  const upload = async () => {
    if (typeof window !== 'undefined' && window.__WORKBENCH__?.remoteOwner === true) {
      await waitForInitialDesktopQuiet(8_000);
    }
    const send = () => address.client.transport.fetch(endpoint(address), { method: 'PUT', priority: 'low', headers: { ...headers(address), 'content-type': 'image/png', 'x-worka-picture': encodeURIComponent(JSON.stringify(metadata)) }, body: snapshot.image });
    let response = await send();
    if (response.status === 401 && address.client.transport.refreshSession) { await address.client.transport.refreshSession(); response = await send(); }
    if (!response.ok) throw new Error(`Picture upload failed (${response.status})`);
  };
  const current = writing.get(key);
  if (current) { current.next = upload; return current.done; }
  const pending: PendingWrite = { done: Promise.resolve() };
  writing.set(key, pending);
  pending.done = (async () => {
    let send: (() => Promise<void>) | undefined = upload;
    while (send) {
      try { await send(); } catch { /* The latest image remains available locally. */ }
      send = pending.next;
      pending.next = undefined;
    }
    writing.delete(key);
  })();
  return pending.done;
}
function subscribe(address: string | undefined, listener: () => void) {
  if (!address) return () => {};
  const set = listeners.get(address) ?? new Set(); set.add(listener); listeners.set(address, set);
  return () => { set.delete(listener); if (!set.size) listeners.delete(address); };
}
export function subscribeNoteSnapshot(address: Address | undefined, listener: () => void) {
  return subscribe(address?.key, listener);
}
const SNAPSHOT_RETRY_DELAYS_MS = [1_500, 3_000, 6_000, 12_000, 25_000] as const;

function useLoadNoteSnapshot(active: Address | undefined) {
  const client = useWorkbenchClient(), online = useWorkbenchOnline();
  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let attempt = 0;
    const run = () => {
      clearTimeout(timer); timer = undefined;
      if (cancelled) return;
      void loadNoteSnapshot(active, online).then(() => {
        if (cancelled || !online || loaded.has(active.key)) return;
        const delay = SNAPSHOT_RETRY_DELAYS_MS[Math.min(attempt++, SNAPSHOT_RETRY_DELAYS_MS.length - 1)]!;
        timer = setTimeout(() => {
          if (!cancelled && document.visibilityState !== 'hidden' && navigator.onLine !== false) run();
        }, delay);
      });
    };
    run();
    const wake = () => {
      if (!cancelled && online && !loaded.has(active.key) && !reading.has(active.key) && document.visibilityState !== 'hidden' && navigator.onLine !== false) run();
    };
    window.addEventListener('online', wake);
    document.addEventListener('visibilitychange', wake);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      window.removeEventListener('online', wake);
      document.removeEventListener('visibilitychange', wake);
    };
  }, [active, online]);
  useEffect(() => {
    if (!active) return;
    return client.subscribeToConnection(undefined, () => {
      if (loaded.get(active.key)?.snapshot) return;
      const pending = reading.get(active.key);
      if (pending) void pending.then(() => loadNoteSnapshot(active, true));
      else void loadNoteSnapshot(active, true);
    }, { defer: true });
  }, [active, client]);
}
export function useNoteSnapshotAddress(noteId: string, mobile = false) {
  const client = useWorkbenchClient(), currentTheme = useTheme().theme;
  const rawTheme = currentTheme?.id;
  const theme = rawTheme ? (mobile ? `${rawTheme}:mobile` : rawTheme) : undefined;
  const address = noteSnapshotAddress(client, noteId, theme, currentTheme?.colorScheme);
  return useMemo(() => address, [client, address?.key]);
}
export function useNoteSnapshot(noteId: string, enabled = true, mobile = false) {
  const address = useNoteSnapshotAddress(noteId, mobile), active = enabled ? address : undefined;
  useLoadNoteSnapshot(active);
  const listen = useCallback((listener: () => void) => subscribe(active?.key, listener), [active]);
  const read = useCallback(() => peekNoteSnapshot(active), [active]);
  return useSyncExternalStore(listen, read, read);
}
/** Picture mode draws bitmaps directly in the worker; React only needs boolean snapshot residency. */
export function useHasNoteSnapshot(noteId: string, enabled = true, mobile = false) {
  const address = useNoteSnapshotAddress(noteId, mobile), active = enabled ? address : undefined;
  useLoadNoteSnapshot(active);
  const listen = useCallback((listener: () => void) => subscribe(active?.key, listener), [active]);
  const read = useCallback(() => Boolean(peekNoteSnapshot(active)?.snapshot), [active]);
  return useSyncExternalStore(listen, read, read);
}

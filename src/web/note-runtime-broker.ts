import { NOTE_SNAPSHOT_ASSET } from '../dom-snapshot-contract';
import {
  NOTE_RUNTIME_CHUNK_PREFIX,
  NOTE_RUNTIME_MODULES,
  NOTE_RUNTIME_PACK_FILE,
  NOTE_RUNTIME_PACK_PREFIX,
  NOTE_RUNTIME_REQUEST_BUDGET_MS,
  NOTE_RUNTIME_ROOT,
} from '../note-runtime-contract';
import { frontendAdmission } from './frontend-admission';

interface RuntimePackData {
  css: string;
  modules: Record<string, string>;
  graph: Record<string, string[]>;
}

interface BrokerState {
  version: string;
  css: string;
  modules: Map<string, string>;
  graph: Record<string, string[]>;
  inFlightFiles: Map<string, Promise<string | undefined>>;
}

export interface NoteRuntimeRelayPayload {
  fallback?: boolean;
  css?: string;
  modules?: Record<string, string>;
  snapshotSource?: string;
}

const REMOTE_WARM_NOTE_CONCURRENCY = 6;
export const NOTE_RUNTIME_MOBILE_VIEWPORT = '(max-width: 768px), (pointer: coarse)';

const brokers = new Map<string, Promise<BrokerState | undefined>>();
let runtimeBrokerWarm = false;

export function isNoteRuntimeBrokerWarm(): boolean {
  return runtimeBrokerWarm;
}
let snapshotPromise: Promise<string | undefined> | undefined;
let snapshotSource: string | undefined;
let sawNoteAdmission = false;
let homeConversationPending = typeof window !== 'undefined' && window.__WORKBENCH__?.remoteOwner === true;
const homeConversationListeners = new Set<() => void>();

export function setHomeConversationPending(pending: boolean): void {
  if (homeConversationPending === pending) return;
  homeConversationPending = pending;
  if (!pending) {
    for (const listener of [...homeConversationListeners]) {
      try { listener(); } catch {}
    }
  }
}

export function waitForHomeConversationSettled(maxWaitMs: number): Promise<void> {
  if (!homeConversationPending) return Promise.resolve();
  return new Promise<void>(resolve => {
    const done = () => {
      clearTimeout(timer);
      homeConversationListeners.delete(done);
      resolve();
    };
    const timer = setTimeout(done, maxWaitMs);
    homeConversationListeners.add(done);
  });
}
const stopTrackingAdmission = frontendAdmission.subscribeActivity(() => {
  const snap = frontendAdmission.snapshot();
  if (snap.notes > 0 || snap.initializing > 0 || snap.waiting > 0) {
    sawNoteAdmission = true;
    stopTrackingAdmission();
  }
});

function validVersion(version: string | undefined): version is string {
  return typeof version === 'string' && /^v[a-f0-9]{16}$/.test(version);
}

function rewriteChunkImports(source: string, deps: readonly string[]): string {
  if (!deps.length) return source;
  let next = source;
  for (const dep of deps) {
    const escaped = dep.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    next = next.replace(new RegExp(`(["'\`])\\.\\/${escaped}\\1`, 'g'), `$1${NOTE_RUNTIME_CHUNK_PREFIX}${dep}$1`);
  }
  return next;
}

function parseRuntimePack(raw: string): RuntimePackData | undefined {
  const trimmed = raw.trim();
  if (!trimmed.startsWith(NOTE_RUNTIME_PACK_PREFIX)) return undefined;
  const jsonText = trimmed.slice(NOTE_RUNTIME_PACK_PREFIX.length).replace(/;\s*$/, '');
  const parsed = JSON.parse(jsonText) as Partial<RuntimePackData>;
  if (!parsed || typeof parsed.css !== 'string' || !parsed.modules || typeof parsed.modules !== 'object' || !parsed.graph || typeof parsed.graph !== 'object') {
    return undefined;
  }
  return parsed as RuntimePackData;
}

function loadSnapshotSource(): Promise<string | undefined> {
  return snapshotPromise ??= fetch(`/workbench/${NOTE_SNAPSHOT_ASSET}`, { credentials: 'same-origin', priority: 'low',
    signal: AbortSignal.timeout(NOTE_RUNTIME_REQUEST_BUDGET_MS) })
    .then(response => response.ok ? response.text() : undefined)
    .catch(() => undefined)
    .then(source => { snapshotSource = source; return source; });
}

function fetchNoteRuntimeText(relativePath: string, init: RequestInit): Promise<string | undefined> {
  const staticOrigin = typeof window !== 'undefined' ? window.__WORKBENCH__?.staticAssetOrigin?.replace(/\/+$/, '') : undefined;
  const read = (url: string, extra?: RequestInit) =>
    fetch(url, { ...init, ...extra }).then(response => response.ok ? response.text() : undefined);
  if (staticOrigin) {
    return read(`${staticOrigin}${relativePath}`, { mode: 'cors', credentials: 'omit' })
      .then(text => text ?? read(relativePath))
      .catch(() => read(relativePath).catch(() => undefined));
  }
  return read(relativePath).catch(() => undefined);
}

export function warmNoteRuntimeBroker(version: string | undefined): Promise<BrokerState | undefined> {
  if (!validVersion(version)) return Promise.resolve(undefined);
  let existing = brokers.get(version);
  if (!existing) {
    existing = (async () => {
      try {
        const rawPack = await fetchNoteRuntimeText(`${NOTE_RUNTIME_ROOT}${version}/${NOTE_RUNTIME_PACK_FILE}`, {
          credentials: 'omit',
          priority: 'high',
          signal: AbortSignal.timeout(NOTE_RUNTIME_REQUEST_BUDGET_MS),
        } as RequestInit);
        if (!rawPack) return undefined;
        const pack = parseRuntimePack(rawPack);
        if (!pack) return undefined;
        const state: BrokerState = {
          version,
          css: pack.css,
          modules: new Map(Object.entries(pack.modules)),
          graph: pack.graph,
          inFlightFiles: new Map(),
        };
        runtimeBrokerWarm = true;
        if (typeof window !== 'undefined' && window.__WORKBENCH__?.remoteOwner === true
          && !window.matchMedia?.(NOTE_RUNTIME_MOBILE_VIEWPORT)?.matches) {
          if ((frontendAdmission as unknown as { noteInitializingLimit?: number }).noteInitializingLimit !== 0) {
            frontendAdmission.setNoteInitializingLimit(REMOTE_WARM_NOTE_CONCURRENCY);
          }
        }
        return state;
      } catch {
        return undefined;
      }
    })();
    brokers.set(version, existing);
    void existing.then(state => {
      if (!state && brokers.get(version) === existing) brokers.delete(version);
    });
  }
  return existing;
}

async function ensureModuleFile(state: BrokerState, fileName: string): Promise<string | undefined> {
  const cached = state.modules.get(fileName);
  if (cached !== undefined) return cached;
  let pending = state.inFlightFiles.get(fileName);
  if (!pending) {
    pending = fetchNoteRuntimeText(`${NOTE_RUNTIME_ROOT}${state.version}/${fileName}`, { credentials: 'omit', signal: AbortSignal.timeout(NOTE_RUNTIME_REQUEST_BUDGET_MS) })
      .then(async raw => {
        if (raw === undefined) return undefined;
        const rewritten = rewriteChunkImports(raw, state.graph[fileName] ?? []);
        state.modules.set(fileName, rewritten);
        return rewritten;
      })
      .catch(() => undefined)
      .finally(() => { state.inFlightFiles.delete(fileName); });
    state.inFlightFiles.set(fileName, pending);
  }
  return pending;
}

export async function resolveNoteRuntimeRelay(
  version: string | undefined,
  runtimeSpecifiers: readonly string[],
  signal?: AbortSignal,
): Promise<NoteRuntimeRelayPayload> {
  const effectiveVersion = validVersion(version) ? version : window.__WORKBENCH__?.noteRuntimeVersion;
  if (!validVersion(effectiveVersion)) return { fallback: true };
  const state = await warmNoteRuntimeBroker(effectiveVersion);
  signal?.throwIfAborted();
  if (!state) return { fallback: true };
  const neededFiles = new Set<string>(state.modules.keys());
  const queue: string[] = [];
  for (const spec of runtimeSpecifiers) {
    if (typeof spec === 'string' && Object.hasOwn(NOTE_RUNTIME_MODULES, spec)) {
      queue.push(NOTE_RUNTIME_MODULES[spec]!);
    }
  }
  const toFetch = new Set<string>();
  while (queue.length) {
    const file = queue.pop()!;
    if (!state.modules.has(file)) toFetch.add(file);
    neededFiles.add(file);
    for (const dep of state.graph[file] ?? []) {
      if (!neededFiles.has(dep) || (!state.modules.has(dep) && !toFetch.has(dep))) {
        queue.push(dep);
      }
    }
  }
  if (toFetch.size > 0) {
    const loaded = await Promise.all([...toFetch].map(file => ensureModuleFile(state, file)));
    signal?.throwIfAborted();
    if (loaded.some(code => code === undefined)) return { fallback: true };
  }
  const modules: Record<string, string> = {};
  for (const file of neededFiles) {
    const code = state.modules.get(file);
    if (code !== undefined) modules[file] = code;
  }
  // Card capture is independent of initial live module execution.
  void loadSnapshotSource();
  return { css: state.css, modules, snapshotSource };
}

/** Waits until initial note startup drains (plus a short settle window), bounded by maxWaitMs. */
export function waitForInitialDesktopQuiet(maxWaitMs: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason);
  if (sawNoteAdmission && frontendAdmission.isIdle()) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    let settleTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      cleanup();
      resolve();
    };
    const onAbort = () => {
      cleanup();
      reject(signal!.reason);
    };
    const check = () => {
      clearTimeout(settleTimer);
      settleTimer = undefined;
      if (sawNoteAdmission && frontendAdmission.isIdle()) {
        settleTimer = setTimeout(finish, 350);
      }
    };
    const maxTimer = setTimeout(finish, maxWaitMs);
    const unsubscribe = frontendAdmission.subscribeActivity(check);
    const cleanup = () => {
      clearTimeout(maxTimer);
      clearTimeout(settleTimer);
      unsubscribe();
      signal?.removeEventListener('abort', onAbort);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    check();
  });
}

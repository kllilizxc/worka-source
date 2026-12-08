/** The two Web documents share draft policy and storage. Native coordinates
 * their order, without decoding drafts or copying editor state itself. */
export interface NativeHandoffParticipant {
  key: string;
  freeze(): void;
  flush(): Promise<void>;
  ready?(signal: AbortSignal): Promise<void>;
  refresh(signal: AbortSignal): Promise<void>;
  resume(): void;
}
export interface NativeHandoffReady { ready: true; participants?: string[] }
export interface NativeHandoffBarrier {
  readonly version: 1;
  inspect(): NativeHandoffReady;
  ready(id: string, required?: readonly string[]): Promise<NativeHandoffReady>;
  prepare(id: string): Promise<NativeHandoffReady>;
  refresh(id: string, required?: readonly string[]): Promise<NativeHandoffReady>;
  cancel(id: string): void;
}
declare global { interface Window { __WORKA_HANDOFF__?: NativeHandoffBarrier } }

export function createNativeHandoffBarrier(options: { freeze?(): void; resume?(): void; leaseMs?: number } = {}) {
  const participants = new Map<string, Set<NativeHandoffParticipant>>(), changes = new Set<() => void>();
  const all = () => [...participants.values()].flatMap(entries => [...entries]);
  const latest = () => [...participants.values()].map(entries => [...entries].at(-1)!);
  const changed = () => { for (const resolve of changes) resolve(); changes.clear(); };
  let active: { id: string; work: Promise<NativeHandoffReady>; reject: (cause: unknown) => void; timer: ReturnType<typeof setTimeout> } | undefined;
  let refreshing: { id: string; phase: 'ready' | 'refresh'; work: Promise<NativeHandoffReady>; reject: (cause: unknown) => void; controller: AbortController } | undefined;
  const resume = () => {
    for (const participant of all()) { try { participant.resume(); } catch {} }
    options.resume?.();
  };
  function synchronize(id: string, required: readonly string[], phase: 'ready' | 'refresh'): Promise<NativeHandoffReady> {
      if (!id || id.length > 128 || required.length > 64 || required.some(key => !key || key.length > 1024)) return Promise.reject(new Error('Invalid handoff identity'));
      if (refreshing) return refreshing.id === id && refreshing.phase === phase ? refreshing.work : Promise.reject(new Error('Handoff already in progress'));
      let resolve!: (value: NativeHandoffReady) => void, reject!: (cause: unknown) => void;
      const controller = new AbortController();
      const work = new Promise<NativeHandoffReady>((yes, no) => { resolve = yes; reject = no; });
      refreshing = { id, phase, work, reject, controller };
      void Promise.resolve().then(async () => {
        const refreshed = new Set<NativeHandoffParticipant>();
        while (true) {
          controller.signal.throwIfAborted();
          if (refreshing?.id !== id) throw new Error('Handoff cancelled');
          if (required.some(key => !participants.has(key))) {
            await new Promise<void>(yes => changes.add(yes));
            continue;
          }
          const next = latest().filter(participant => !refreshed.has(participant));
          if (!next.length) break;
          await Promise.all(next.map(async participant => { await (phase === 'ready' ? participant.ready?.(controller.signal) : participant.refresh(controller.signal)); controller.signal.throwIfAborted(); refreshed.add(participant); }));
        }
        controller.signal.throwIfAborted();
        if (refreshing?.id !== id) throw new Error('Handoff cancelled');
        refreshing = undefined; resolve({ ready: true });
      }).catch(error => { if (refreshing?.id === id) refreshing = undefined; reject(error); });
      return work;
    
  }
  const barrier: NativeHandoffBarrier = {
    version: 1,
    inspect() { return { ready: true, participants: [...participants.keys()] }; },
    prepare(id) {
      if (!id || id.length > 128) return Promise.reject(new Error('Invalid handoff identity'));
      if (active) return active.id === id ? active.work : Promise.reject(new Error('Handoff already in progress'));
      let resolve!: (value: NativeHandoffReady) => void, reject!: (cause: unknown) => void;
      const work = new Promise<NativeHandoffReady>((yes, no) => { resolve = yes; reject = no; });
      const timer = setTimeout(() => { barrier.cancel(id); }, options.leaseMs ?? 8_000);
      active = { id, work, reject, timer };
      try { options.freeze?.(); for (const participant of all()) participant.freeze(); }
      catch (error) { reject(error); barrier.cancel(id); return work; }
      void Promise.resolve().then(async () => {
        const flushed = new Set<NativeHandoffParticipant>();
        while (true) {
          if (active?.id !== id) throw new Error('Handoff cancelled');
          const next = all().filter(participant => !flushed.has(participant));
          if (!next.length) break;
          await Promise.all(next.map(async participant => { await participant.flush(); flushed.add(participant); }));
        }
        if (active?.id !== id) throw new Error('Handoff cancelled');
        resolve({ ready: true, participants: [...participants.keys()] });
      }).catch(error => { reject(error); barrier.cancel(id); });
      return work;
    },
    ready(id, required = []) { return synchronize(id, required, 'ready'); },
    refresh(id, required = []) { return synchronize(id, required, 'refresh'); },
    cancel(id) {
      if (active?.id === id) {
        clearTimeout(active.timer); const reject = active.reject; active = undefined;
        reject(new Error('Handoff cancelled')); resume();
      }
      if (refreshing?.id === id) {
        const previous = refreshing; refreshing = undefined;
        previous.controller.abort(new Error('Handoff cancelled')); previous.reject(new Error('Handoff cancelled')); changed();
      }
    },
  };
  return { barrier, register(participant: NativeHandoffParticipant) {
    if (!participant.key || participant.key.length > 1024) throw new Error('Invalid handoff participant');
    const entries = participants.get(participant.key) ?? new Set<NativeHandoffParticipant>();
    entries.add(participant); participants.set(participant.key, entries);
    if (active) participant.freeze();
    changed();
    return () => { entries.delete(participant); if (!entries.size) participants.delete(participant.key); changed(); };
  } };
}

let shared: ReturnType<typeof createNativeHandoffBarrier> | undefined;
export function installNativeHandoffBarrier(target: Window = window) {
  if (shared) { target.__WORKA_HANDOFF__ = shared.barrier; return; }
  let frozen = false, composing = false;
  const stopInput = (event: Event) => { if (frozen) { event.preventDefault(); event.stopImmediatePropagation(); } };
  target.document.addEventListener('compositionstart', () => { composing = true; }, true);
  target.document.addEventListener('compositionend', () => { composing = false; }, true);
  target.document.addEventListener('beforeinput', stopInput, true);
  shared = createNativeHandoffBarrier({
    freeze() { if (composing) throw new Error('Composition in progress'); frozen = true; },
    resume() { frozen = false; },
  });
  target.__WORKA_HANDOFF__ = shared.barrier;
}
export function registerNativeHandoffParticipant(participant: NativeHandoffParticipant): () => void {
  if (typeof window === 'undefined') return () => {};
  installNativeHandoffBarrier();
  return shared!.register(participant);
}

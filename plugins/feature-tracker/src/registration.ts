import { resolve } from 'node:path';
import { existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import type { Extension } from '../../../src/extensions';
import { activeExecutableContract } from '../../../src/note-capabilities';

type Tracker = Extension & { stop?(): Promise<void>; observe(invalidate: (error?: unknown) => void, signal: AbortSignal): () => void };

/** Runs the official GitHub tracker backend with per-note storage and normal extension cleanup. */
export async function registerOfficialTracker(app: { dataRoot: string; note?(id: string): Promise<{ value: { desktopId?: string; archived?: boolean; codeVersion?: string; capabilityContract?: unknown } }>; resources?: import('../../../src/runtime/types').RuntimeHost['resources']; extensions: { register(name: string, provider: Extension): (() => Promise<void>) | Promise<() => Promise<void>> } }, packageRoot: string, bunCommand: string) {
  const root = resolve(packageRoot, 'plugins/feature-tracker');
  const compiled = resolve(packageRoot, 'dist/feature-tracker');
  const useCompiled = existsSync(resolve(compiled, 'backend.js'));
  // A checkout can still run directly; release payloads contain only compiled implementation.
  const backendEntry = useCompiled ? resolve(compiled, 'backend.js') : resolve(root, 'src/backend.js');
  const { TrackerBackend, trackerPoll } = await import(pathToFileURL(backendEntry).href);
  const backends = new Map<string, Tracker>();
  const backendFor = (noteId?: string) => {
    if (!noteId || !/^[a-zA-Z0-9_-]+$/.test(noteId)) throw new Error('功能进展需要有效便笺上下文');
    let backend = backends.get(noteId);
    if (!backend) {
      backend = new TrackerBackend({
        root,
        home: resolve(app.dataRoot, 'plugins/official-feature-tracker', noteId),
        command: bunCommand,
        resourceName: 'official-feature-tracker',
        ...(useCompiled ? { runtimeEntry: resolve(compiled, 'managed.js'), cliEntry: resolve(compiled, 'cli.js') } : {}),
      }) as Tracker;
      backends.set(noteId, backend);
    }
    return backend;
  };
  const resourceNote = async (input: unknown, scopeNoteId?: string) => {
    if (!scopeNoteId) throw Error('功能进展需要便笺上下文');
    const requested = (input as { targetNoteId?: unknown } | null)?.targetNoteId;
    if (requested === undefined) return scopeNoteId;
    if (typeof requested !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(requested)) throw Error('功能进展便笺 ID 无效');
    if (!app.note) throw Error('跨便笺读取需要宿主便笺服务');
    const [source, target] = await Promise.all([app.note(scopeNoteId), app.note(requested)]);
    const actions = source.value.desktopId && source.value.desktopId === target.value.desktopId && !target.value.archived
      ? activeExecutableContract(target.value)?.actions.map(action => action.name) : undefined;
    if (!actions?.includes('setArchiveStatus') || !actions?.includes('confirmGameCandidate')) {
      throw Error('只能读取同一桌面的官方功能进展');
    }
    return requested;
  };
  return app.extensions.register('official-feature-tracker', {
    resources: Object.fromEntries(['state', 'diagnostics', 'feature', 'summary', 'body', 'directory', 'page', 'projects', 'record'].map(name => [name, {
      version: '5', ...(name === 'summary' ? { poll: trackerPoll } : {}),
      async subscribe(input, invalidate, context) {
        const noteId = context.scope.noteId;
        if (!noteId) throw Error('功能进展需要便笺上下文');
        const target = (name === 'state' || name === 'summary') ? await resourceNote(input, noteId) : noteId;
        context.signal.throwIfAborted();
        return backendFor(target).resources![name]!.subscribe!(input, invalidate, context);
      },
      ...(name === 'summary' ? { async refresh(input, context) {
        const target = await resourceNote(input, context.scope.noteId);
        context.signal.throwIfAborted();
        return backendFor(target).resources![name]!.refresh!(input, context);
      } } : {}),
      async load(input, context) {
        const target = (name === 'state' || name === 'summary') ? await resourceNote(input, context.scope.noteId) : context.scope.noteId;
        context.signal.throwIfAborted();
        return backendFor(target).resources![name]!.load(input, context);
      },
      query: {
        async subscribe(input, invalidate, context) {
          const target = (name === 'state' || name === 'summary') ? await resourceNote(input, context.scope.noteId) : context.scope.noteId;
          context.signal.throwIfAborted();
          return backendFor(target).resources![name]!.query!.subscribe!(input, invalidate, context);
        },
        async load(input, context) {
          // Authorize the real caller on every read; local file projection never starts or refreshes a stopped backend.
          const target = (name === 'state' || name === 'summary') ? await resourceNote(input, context.scope.noteId) : context.scope.noteId;
          context.signal.throwIfAborted();
          return backendFor(target).resources![name]!.query!.load(input, context);
        },
      },
    } satisfies NonNullable<Extension['resources']>[string]])),
    async invoke(method, input, caller) {
      return backendFor(caller.noteId).invoke(method, input, caller);
    },
    async exportContent(input, signal) {
      const notes: Record<string, import('../../../src/core/types').JsonValue> = {};
      for (const [noteKey, noteId] of Object.entries(input.notes ?? {})) {
        signal?.throwIfAborted();
        const exported = await backendFor(noteId).exportContent?.({ desktopId: input.desktopId, notes: { [noteKey]: noteId } }, signal);
        if (exported !== undefined) notes[noteKey] = exported;
      }
      return Object.keys(notes).length ? { version: 1, notes } : undefined;
    },
    async importContent(input, signal) {
      const payload = input.content as Record<string, unknown> | null;
      if (!payload || typeof payload !== 'object' || Array.isArray(payload) || payload.version !== 1) {
        throw new Error('无效的 Feature Tracker 导入数据格式');
      }
      const perNote = payload.notes && typeof payload.notes === 'object' && !Array.isArray(payload.notes)
        ? payload.notes as Record<string, import('../../../src/core/types').JsonValue>
        : undefined;
      for (const [noteKey, noteId] of Object.entries(input.notes ?? {})) {
        signal?.throwIfAborted();
        const ledger = perNote ? perNote[noteKey] : input.content;
        if (ledger === undefined) continue;
        await backendFor(noteId).importContent?.({ desktopId: input.desktopId, notes: { [noteKey]: noteId }, content: ledger }, signal);
      }
    },
    quiescence: { pause() {}, inspect: async () => ({ idle: true, nextWakeAt: null }), resume() {} },
    async beginClose() { await Promise.all([...backends.values()].map(backend => backend.stop?.())); },
    async close() { await Promise.all([...backends.values()].map(b => b.close())); backends.clear(); },
  });
}

import type { WorkaExtensionHost } from '../../src/host';
import { TaskArchiveSync } from './service';
import { readNativeArchiveState } from './native-state';
import { featureTrackerProvider } from '../feature-tracker/src/provider';
import { resolve } from 'node:path';

/** Optional business coordination, registered against the generic action-review protocol. */
export async function registerTaskArchive(host: WorkaExtensionHost, onError: (error: unknown) => void, replay = false) {
  const featureCall = async (noteId: string, method: string, input: Record<string, unknown>) => {
    const note = (await host.app.note(noteId)).value;
    const provider = await featureTrackerProvider(typeof note.activeDirectory === 'string' ? note.activeDirectory : undefined, [...host.registered()]);
    if (!host.runtime.extensions) throw Error('Extension actions unavailable');
    const result = await host.runtime.extensions.request(provider, method, input, {access: {noteId, version: note.codeVersion ?? '', caller: {kind: 'user'}}});
    return {provider,result};
  };
  const sync = new TaskArchiveSync({
    core: host.app.core,
    readArchiveState: noteId => readNativeArchiveState(host.runtime,host.app.core,noteId),
    completeTodo: (noteId,id) => host.app.requireEngine().invoke(noteId,'updateStatus',{id,status:'done'},{kind:'action',noteId}),
    pendingRecords: host.app.records({owner:'task-archive',collection:'pending',storagePrefix:'task-archive-pending:'}),
    archiveDesk: (noteId,id) => host.app.requireEngine().invoke(noteId,'archiveTask',{id},{kind:'action',noteId}),
    resolveRecords: async (noteId,recordId) => (await host.app.recordResolver.resolve({noteId,recordId})).records,
    archivePreview: async (noteId, key) => {
      const note = await host.app.note(noteId);
      if (!host.runtime.previews?.command) throw Error('Preview actions unavailable');
      return host.runtime.previews.command('archive', {key}, {access: {noteId, version: note.value.codeVersion ?? '', caller:{kind:'system'}}});
    },
    readFeatures: async noteId => {
      const {provider,result} = await featureCall(noteId, 'state', {});
      const state = result as {
        context: { home: string };
        features?: Array<{ id: string; title?: string; archived?: boolean }>;
        errors?: unknown[];
      };
      return {
        scope: JSON.stringify([provider, resolve(state.context.home)]),
        features: state.features ?? [],
        incomplete: Boolean(state.errors?.length),
      };
    },
    archiveFeature: async (noteId, id) => (await featureCall(noteId, 'archive', {id,archived:true})).result,
    onError,
  });
  const kindLabels = {desk:'执行台',preview:'Preview',feature:'Feature Tracker',todo:'TodoList（移到已完成）'};
  const remove = host.actionReviews.register('task-archive', {
    sourceActionOnReviewFailure: true,
    async plan(request) {
      let plan;
      try { plan = await sync.plan(request); }
      catch (error) { onError(error); return null; }
      if (!plan) return null;
      const label = (item: (typeof plan.sources)[number]) => ({...item, kindLabel: kindLabels[item.kind]});
      return {...plan, sources: plan.sources.map(label), related: plan.related.map(label), warnings: [...plan.warnings,
        ...(plan.related.some(item => item.kind === 'preview') ? ['同步归档会停止关联预览并清理资源；清理失败时保留候选并显示错误。'] : [])]};
    },
    execute: (request, fingerprint, related, run) => sync.execute(request, fingerprint, related, run),
  });
  let closing: Promise<void> | undefined;
  const close = () => closing ??= (async () => { await remove(); await sync.close(); })();
  try {
    if (!replay) await sync.start();
    return await host.register('task-archive', {invoke: async () => {throw Error('Use the note action review protocol');}, quiescence: sync.quiescence, beginClose: remove, close});
  } catch (error) { await close(); throw error; }
}

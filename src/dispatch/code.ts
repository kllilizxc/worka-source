import { authorizeEffect, externalRpcProposal } from '../external-actions';
import { wireValue, isObject, optionalText, requireNoteId as noteId, text, textPage } from '../service-helpers';
import type { DispatchHandlers } from './types';
import { noteSourceAuthority } from '../object-read-tree';
import { sourceFingerprint, sourceTextFile } from '../updates/source-tree';

async function coordinated<T>(engine: import('../application/contracts').CodeEngine, noteId: string, caller: import('../application/contracts').Caller, operation: () => Promise<T>, signal?: AbortSignal) {
  const editor = caller.sessionId ?? `user:${caller.device ?? 'local'}`;
  return engine.withCodeEdit ? engine.withCodeEdit(noteId, editor, operation, signal) : operation();
}

export const codeHandlers = {
  'task.archive.plan': async ({service,input,caller}) => {
    return service.actionReviews.plan({noteId:noteId(input),action:text(input.action,'action'),input:isObject(input.input)?input.input:{}});
  },
  'commands.invoke': ({ service, input, caller }) => {
    if (caller.kind !== 'user') throw new Error('Commands require the authenticated host entry');
    if (!!input.noteId === !!input.componentId) throw new Error('Command requires exactly one owner');
    return service.commands.invoke({ requestId: text(input.requestId, 'requestId'), name: text(input.name, 'name'), ...(input.componentId ? {componentId:text(input.componentId,'componentId')} : {noteId:noteId(input)}), input: input.input, ...(caller.locale ? {locale:caller.locale} : {}) });
  },
  'commands.receipt': ({ service, input, caller }) => {
    if (caller.kind !== 'user') throw new Error('Commands require the authenticated host entry');
    if (!!input.noteId === !!input.componentId) throw new Error('Command requires exactly one owner');
    return service.commands.receipt({ requestId: text(input.requestId, 'requestId'), name: text(input.name, 'name'), ...(input.componentId ? {componentId:text(input.componentId,'componentId')} : {noteId:noteId(input)}), input: input.input, ...(caller.locale ? {locale:caller.locale} : {}) });
  },
  'commands.cancel': ({ service, input }) => service.commands.cancel(text(input.executionId, 'executionId')),
  'note.runtime': async ({ service, input, caller }) => {
    if (input.method === 'db.delete') await authorizeEffect(service.core, noteId(input), caller, {proposal:externalRpcProposal(noteId(input),'note.runtime',input,'删除数据')});
    return service.requireEngine().runtime(noteId(input), text(input.method, 'method'), isObject(input.params) ? input.params : {}, caller);
  },
  'code.get': async ({ service, input, caller, signal }) => {
    const engine = service.requireEngine(), id = noteId(input);
    // Index and file reads share one source scope, so an index never advertises unreadable files.
    const before = await noteSourceAuthority(service, caller, id, input.path !== undefined);
    const reauthorize = async () => {
      const after = await noteSourceAuthority(service, caller, id, input.path !== undefined);
      if (before.directory !== after.directory || before.stamp !== after.stamp) throw new Error('读取期间授权已变化，请重试');
      signal?.throwIfAborted();
    };
    if (input.path !== undefined) {
      const directory = before.directory!;
      const content = await sourceTextFile(directory, input.path);
      if (content === undefined) throw new Error('源码文件不是 UTF-8 文本');
      // One tree fingerprint per page; rereading the file binds this content to that fingerprint.
      const sourceVersion = await sourceFingerprint(directory);
      if (input.sourceVersion !== undefined && input.sourceVersion !== sourceVersion) throw new Error('源码已变化，请重新读取后再续读');
      if (await sourceTextFile(directory, input.path) !== content) throw new Error('读取期间源码已变化，请重试');
      await reauthorize();
      return { sourceVersion, file: { path: input.path, ...textPage(content, input.offset, input.limit) } };
    }
    if (input.offset !== undefined || input.limit !== undefined) throw new Error('code.get 分段读取需要文件 path');
    const state = await engine.get(id);
    if (input.sourceVersion !== undefined && input.sourceVersion !== state.sourceVersion) throw new Error('源码已变化，请重新读取');
    const versions = engine.versions ? await engine.versions(id).catch(() => undefined) : undefined;
    await reauthorize();
    return versions?.length ? { ...state, versions } : state;
  },
  'code.rollback': async context => {
    const { service, input, signal } = context, engine = service.requireEngine();
    if (!engine.rollback) throw new Error('当前运行器不支持回退');
    return coordinated(engine, noteId(input), context.caller, () => engine.rollback!(noteId(input), text(input.version, 'version'), signal), signal);
  },
  'code.save': async context => {
    const { service, input, signal } = context;
    signal?.throwIfAborted();
    const engine = service.requireEngine(), id = noteId(input);
    return coordinated(engine, id, context.caller, async () => {
      const sourceVersion = optionalText(input.sourceVersion) ?? (await engine.get(id)).sourceVersion;
      signal?.throwIfAborted();
      const saved = await engine.save(id, input.files ?? [], sourceVersion, input.deleteFiles, undefined, signal, input.edits);
      if (!saved.version) throw new Error('保存没有返回源码版本，不能构建候选');
      return engine.prepareCandidate(id, saved.version, signal);
    }, signal);
  },
  'code.cancel': async ({ service, input }) => { const engine = service.requireEngine(); if (!engine.cancel) throw new Error('当前运行器不支持取消构建'); return engine.cancel(noteId(input)); },
  'code.replace': async ({service,input,caller,signal}) => {
    const engine=service.requireEngine();
    if(!engine.replace) throw new Error('运行器不支持原子结构替换');
    return coordinated(engine, input.noteId, caller, () => engine.replace!(input.noteId,input,signal), signal);
  },
  'code.activate': async context => {
    const { service, input, signal, caller } = context;
    const engine = service.requireEngine();
    return coordinated(engine, noteId(input), caller, async () => {
      if (input.published === true) {
        if (input.version !== undefined || input.sourceVersion !== undefined || input.retire) throw new Error('published 激活不接受候选参数');
        return engine.activatePublished(noteId(input), signal);
      }
      if (input.sourceVersion !== undefined) {
        const state = await engine.get(noteId(input));
        const alreadyPublished = input.version !== undefined && state.activeVersion === input.version;
        if (state.sourceVersion !== input.sourceVersion && !alreadyPublished) throw new Error('源码已变化，请重新读取');
      }
      return engine.activateChecked(noteId(input), signal, text(input.version, 'version'), input.retire);
    }, signal); },
  'action.invoke': ({ service, input, caller }) => service.requireEngine().invoke(noteId(input), text(input.action ?? input.name, 'action'), input.input ?? {}, {
    ...caller,
    // Receipt IDs are model input, not evidence of the current user request.
    // An empty value explicitly means no trusted origin, and prevents fallback
    // to a caller-supplied receipt ID in downstream authorization.
    originRequestId: caller.originRequestId ?? caller.requestId ?? '',
    requestId: input.dryRun === true ? undefined : optionalText(input.requestId),
    ...(input.dryRun === true ? { dryRun: true } : {}),
  }).then(wireValue),
} satisfies DispatchHandlers;

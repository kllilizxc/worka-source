import { authorizeEffect, externalRpcProposal, refuseEffectInTrial } from '../external-actions';
import { describeNoteInterfaces, readNoteInterface, discoveryDesktop } from '../note-discovery';
import { activeExecutableContract, hasStoredModelContract, readableExecutableContract } from '../note-capabilities';
import { isNotePalette } from '@dsh-workbench/runtime/internal';
import { pointer } from '../json-pointer';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readNotePublication, copyPublication } from '../note-publication';
import { initializeNoteConfig, requiredConfigFields, validateModelData } from '../note-config';
import { resolveDesktopInitialState } from '../desktop-template';
import { noteConfigRef } from '@dsh-workbench/runtime/internal';
import { clean, optionalText, pick, requireNoteId as noteId, skillNames, text, textPage } from '../service-helpers';
import { latestExecutionsByNote } from '../view-projections';
import { archiveNote, deleteNote, makeNoteVisible } from '../note-lifecycle';
import type { DispatchContext, DispatchHandlers, DispatchRequest } from './types';
import { storeRefNotes, requireSameDesktop } from '../note-control';
import { validateNoteStateWrite } from '../note-model-validation';
import { isObject } from '../service-helpers';
import { completeNoteInitialization } from '../note-initialization';
import { startInitialization, type InitializationEntry } from '../note-provider-initialization';
import { noteReadiness } from '../note-readiness';
import { linkInterface } from './link-interface';
import { withoutActivationEvidence } from '../runtime/compact-check';

async function readQuery({ service, input, caller, signal }: DispatchContext & { input: Record<string, unknown> }, revalidate = false) {
  const id = noteId(input), name = text(input.name ?? input.query, 'name');
  return service.resources.read(
    {name:'note.query',input:{noteId:id,name,input:clean(input.input===undefined?{}:input.input) as import('../resources/types').ResourceValue}},
    {workspace:service.workspaceRoot,access:caller.kind==='user'?'user':'agent',caller:{kind:caller.kind==='action'?'agent':caller.kind,sessionId:caller.sessionId,requestId:caller.requestId,originRequestId:caller.originRequestId,userOrigin:caller.userOrigin,workOrigin:caller.workOrigin,skillCause:caller.skillCause}},signal,revalidate);
}

export async function initializeNote({service,input,caller}:DispatchRequest<'note.initialization.start'>, entry:InitializationEntry=input.repair?'repair':'start') {
  if(service.replay||caller.replay||caller.dryRun)throw new Error('初始化不能在回放或试跑中执行');
  const id = noteId(input);

  const before = await service.note(id);
  // A retried import cannot override a later pause, archive, or explicit start.
  // Notes preserved without an active runtime (e.g. ABI-incompatible imports) stay paused until upgraded.
  if (entry === 'import' && (before.value.archived || before.value.followingRevision
    || (Boolean(before.value.codePath) && !before.value.codeVersion && !before.value.activeDirectory))) return {requestId: input.requestId};
  const result = await startInitialization(service, id, before.value.name, text(input.requestId, 'requestId'), caller, entry);
  // Explicit initialization enables the imported instance's ordinary lifecycle.
  // Reopening its conversation is not a request to override a later user pause.
  if (entry !== 'repair' && before.value.followingPaused) {
    const current = await service.note(id);
    if ((current.value.followingRevision ?? 0) !== (before.value.followingRevision ?? 0)) return result;
    try { await service.core.resumeFollowing(id, {expectedRevision:current.revision, skipMissed:true}); }
    catch (error) {
      // Concurrent starts may already have enabled the same instance. A newer
      // paused revision must remain paused rather than being overwritten.
      if ((await service.note(id)).value.followingPaused) throw error;
    }
    await service.engine?.resume(id);
  }
  return result;
}

export const noteHandlers = {
  'note.initialization.start': initializeNote,
  'note.initialization.complete': async ({ service, input }) => {
    const id = noteId(input);

    const done = await completeNoteInitialization(service.core, id, input.verification, await noteReadiness(service, id));
    const current = await service.note(id);
    if (current.value.followingPaused && (current.value.followingRevision ?? 0) === 0
      && !(Boolean(current.value.codePath) && !current.value.codeVersion && !current.value.activeDirectory)) {
      try { await service.core.resumeFollowing(id, { expectedRevision: current.revision, skipMissed: true }); }
      catch (error) { if ((await service.note(id)).value.followingPaused) throw error; }
      await service.engine?.resume(id);
    }
    return done;
  },
  'note.query': request => readQuery(request),
  'note.query.revalidate': request => readQuery(request, true),
  'note.describe': request => describeNoteInterfaces(request),
  'note.interface': request => readNoteInterface(request),
  'note.linkInterface': linkInterface,
  'note.contract.read': ({ service, input }) => service.contracts.read(noteId(input), optionalText(input.path), input.offset as number | undefined, input.limit as number | undefined),

  'note.publication.adopt': async ({ service, input, caller }) => {

    const id = noteId(input); const note = (await service.note(id)).value;
    if ((note.codeVersion ?? null) !== (input.baseVersion ?? null)) throw new Error('便笺版本已变化，请重新核对发布源码');
    const directory = typeof note.activeDirectory === 'string' ? note.activeDirectory : note.codePath;
    if (!directory) throw new Error('便笺没有作者目录');
    const definition = await readNotePublication(directory);
    const target = await mkdtemp(join(tmpdir(), 'worka-publication-'));
    try { await copyPublication(directory, target, definition); }
    finally { await rm(target, { recursive: true, force: true }); }
    await initializeNoteConfig(service.core, id);
    await service.core.updateNote(id, { publicationDefinition: definition as any, publicationMode: 'local', publicationTemplate: null });
    return { accepted: true, mode: 'local', definition };
  },
  'note.model.get': async ({ service, input }) => {
    const row = await service.note(noteId(input));
    return { modelSelection: row.value.sessionModel ?? null, revision: row.revision };
  },
  'note.model.update': async ({ service, input, caller }) => {

    const selection = input.modelSelection;
    if (selection !== null) {
      if (!selection || typeof selection !== 'object' || Array.isArray(selection)) throw new Error('无效模型配置');
      const value = selection as Record<string, unknown>;
      const catalog = await service.native.modelCatalog();
      const model = catalog.groups.find(group => group.id === value.provider)?.models.find(model => model.id === value.model);
      if (!model || (value.reasoningEffort !== undefined && !model.reasoning?.efforts.some(effort => effort.id === value.reasoningEffort))) throw new Error('该模型或推理级别当前不可用，请刷新模型列表');
    }
    const value = selection as import('../core/types').ScheduleModel | null;
    const row = await service.core.updateNote(noteId(input), { sessionModel: value ? { provider: value.provider, model: value.model, ...(value.reasoningEffort === undefined ? {} : { reasoningEffort: value.reasoningEffort }) } : null }, { expectedRevision: text(input.baseRevision, 'baseRevision') });
    return { modelSelection: row.value.sessionModel ?? null, revision: row.revision };
  },
  'note.config.get': async ({ service, input }) => {
    const id = noteId(input); const note = await service.note(id);
    await initializeNoteConfig(service.core, id);
    const row = (await service.core.readRecord('states', noteConfigRef(id)))!;
    return { ref: row.key, value: row.value, revision: row.revision, required: [...requiredConfigFields(note.value)] };
  },
  'note.config.update': async ({ service, input, caller }) => {

    const id = noteId(input); const note = await service.note(id);
    if (!input.value || typeof input.value !== 'object' || Array.isArray(input.value)) throw new Error('配置必须为 JSON 对象');
    const resolved = await resolveDesktopInitialState(input.value as import('../core/types').JsonValue, service.notePorts.initialState);
    if (!resolved || typeof resolved !== 'object' || Array.isArray(resolved)) throw new Error('配置必须为 JSON 对象');
    const contract = activeExecutableContract(note.value);
    if (contract) validateModelData({ ...contract, model: { config: contract.model?.config, bindings: contract.model?.bindings } }, {}, resolved);
    const row = await service.core.writeRecord('states', noteConfigRef(id), resolved, { expectedRevision: text(input.baseRevision, 'baseRevision') });
    let runtimeError: string | undefined;
    if (!note.value.followingPaused && service.engine) {
      try { await service.engine.pause(id); await service.engine.resume(id); }
      catch (error) { runtimeError = `配置已保存，但后台重新启动失败：${String(error)}`; }
    }
    return { ref: row.key, value: row.value, revision: row.revision, ...(runtimeError ? {runtimeError} : {}) };
  },
  'note.conversation.open': async ({ service, input, caller }) => {

    return service.prepare({ noteId: text(input.noteId, 'noteId') }, caller);
  },
  'note.create': ({ service, input, caller }) => service.createNote(input, caller),
  'note.find': async request => {
    const { service, input, caller } = request;
    const desktopId = await discoveryDesktop(request, optionalText(input.desktopId));
    const notes = await service.core.listNotes({ query: optionalText(input.query), desktopId });
    if (caller.kind === 'agent' || input.offset !== undefined || input.limit !== undefined) {
      const offset = input.offset ?? 0, limit = input.limit ?? 25;
      return {
        items: notes.slice(offset, offset + limit).map(({ key, value }) => clean({
          id: key, desktopId: value.desktopId, title: value.name.slice(0, 160), purpose: value.purpose?.slice(0, 320),
          archived: value.archived, storeRef: value.stateRef,
        })),
        total: notes.length,
        nextOffset: offset + limit < notes.length ? offset + limit : null,
      };
    }
    const ids = notes.map(row => row.key);
    const [latestByNote, activeByNote] = await Promise.all([latestExecutionsByNote(service.core, ids), service.activeExecutionsByNote(ids)]);
    return Promise.all(notes.map(row => service.noteView(row, latestByNote.get(row.key) ?? null, { activeRun: activeByNote.get(row.key) ?? null })));
  },
  'note.read': async ({ service, input }) => {
    const note = (await service.note(noteId(input))).value;
    const metadata = clean({ id: note.id, title: note.name, icon: note.icon ?? undefined, purpose: note.purpose, conversationRole: note.conversationRole ?? 'note', cwd: note.cwd, skills: note.skills, configRef: noteConfigRef(note.id) });
    const contract = readableExecutableContract(note);
    if (contract?.model || hasStoredModelContract(note)) return { ...metadata, codeVersion: note.codeVersion,
      queries: (contract?.queries ?? []).map(({ name, description }) => ({ name, description })) };
    const path=optionalText(input.path)??'';
    const paged = input.offset !== undefined || input.limit !== undefined;
    type StatePage = { state: import('../core/types').JsonValue; offset?: number; totalCharacters?: number; nextOffset?: number; offsetUnit?: 'unicode-code-points' };
    const state = await service.core.readProjected<import('../core/types').JsonValue, StatePage>('states', note.stateRef, value => {
      const selected = pointer(value, path);
      if (!paged) return { state: selected };
      if (typeof selected !== 'string') throw new Error('note.read offset/limit 只用于字符串；请先用 path 选择文本字段');
      const { content, ...range } = textPage(selected, input.offset, input.limit);
      return { state: content, ...range };
    });
    if (input.stateRevision !== undefined && input.stateRevision !== state?.revision) throw new Error('便笺状态已变化，请重新读取后再续读');
    return clean({ ...metadata, storeRef: note.stateRef, ...(path?{path}:{}), ...(state?.value ?? { state: {} }), stateRevision: state?.revision });
  },
  // What the note looks like now: the compact view rendered in both themes, as images the model can open.
  'note.preview': async ({ service, input, signal }) => {
    const note = (await service.note(noteId(input))).value;
    const engine = service.requireEngine();
    const version = note.candidateVersion ?? note.codeVersion;
    if (!version) return { status: 'unchecked', reason: '便笺还没有可显示的版本' };
    if (!engine.compactCheck) return { status: 'unchecked', reason: '此宿主没有渲染检查' };
    return withoutActivationEvidence(await engine.compactCheck(note.id, version, signal));
  },
  'note.get': async ({ service, input }) => {
    const note = await service.note(noteId(input));
    return { ...await service.noteView(note, undefined, { includeState: true }), code: await service.engine?.get(noteId(input)) };
  },
  'note.update': async ({ service, input, caller }) => {
    if (Object.hasOwn(input, 'value') || Object.hasOwn(input, 'patch')) {
      if (Object.hasOwn(input, 'value') === Object.hasOwn(input, 'patch') || ['paletteId','title','summary','skills','cwd','workspaceId'].some(key => Object.hasOwn(input, key))) throw new Error('状态更新需且只能指定 value 或 patch，不能同时修改元数据');
      const id = noteId(input), ref = text(input.stateRef, 'stateRef'), revision = text(input.baseRevision, 'baseRevision');
      const note = await service.note(id);
      if (note.value.stateRef !== ref) throw new Error('状态引用已改变，请重新读取便笺');
      const owners = await storeRefNotes(ref, service.core);
      const ownerRows = await Promise.all(owners.map(ownerId => service.core.getNote(ownerId)));
      if (!ownerRows.length || ownerRows.some(row => !row)) throw new Error('状态所属便笺已改变，请重新读取');
      for (const row of ownerRows) await requireSameDesktop(service.core, caller, row!.value.desktopId);
      const contract = activeExecutableContract(note.value);
      if (contract?.model) {
        const mutations = contract.actions
          .filter(action => action.executionKind === 'mutation').map(action => action.name);
        throw new Error(`模型便笺的数据须通过 action.invoke 调用 mutation${mutations.length ? `（${mutations.join('、')}）` : ''} 更新；note.update 的 value/patch 仅用于无模型便笺。用 note.describe 查看接口、note.interface 读取参数、note.query 读取业务数据。`);
      }
      const state = await service.core.readRecord('states', ref);
      if (!state) throw new Error('找不到状态');
      if (!Object.hasOwn(input, 'value') && (!isObject(state.value) || !isObject(input.patch))) throw new Error('patch 仅适用于对象状态');
      const next = Object.hasOwn(input, 'value') ? input.value : { ...state.value as object, ...input.patch as object };
      const checks = ownerRows.map(row => ({ table: 'notes', key: row!.key, expectedRevision: row!.revision }));
      const [saved] = await service.core.commitRecords([{ table: 'states', key: ref, value: next, expectedRevision: revision, skipUnchanged: true,
        ...(caller.skillCause ? { origin: { chain: caller.skillCause.chain, deliveryId: caller.skillCause.eventId } } : {}) }], {
        checks, scopes: [{ table: 'notes', prefix: '' }], verify: async () => {
          const latest = await storeRefNotes(ref, service.core);
          if ((await service.core.getNote(id))?.value.stateRef !== ref || latest.length !== owners.length || owners.some(owner => !latest.includes(owner))) throw new Error('状态所属便笺已改变，请重新读取');
          await validateNoteStateWrite(service.core, ref, next);
        },
      });
      return { accepted: true, revision: saved!.revision };
    }
    if (input.stateRef !== undefined || input.baseRevision !== undefined) throw new Error('状态更新需指定 value 或 patch');
    if (input.paletteId !== undefined && !isNotePalette(input.paletteId)) throw new Error('无效的便笺配色');
    if ('body' in input) throw new Error('正文请通过 note.update 和 baseRevision 更新');

    const row = await service.core.updateNote(noteId(input), { ...clean({ name: optionalText(input.title), purpose: optionalText(input.summary), ...(input.skills === undefined ? {} : { skills: skillNames(input.skills) }), ...(input.cwd === undefined ? {} : { cwd: text(input.cwd, 'cwd') }), ...(input.workspaceId === undefined ? {} : { workspaceId: text(input.workspaceId, 'workspaceId') }) }), ...(input.paletteId === undefined ? {} : { paletteId: input.paletteId as import('@dsh-workbench/runtime/internal').NotePaletteId, color: undefined }) });
    return { accepted: true, revision: row.revision };
  },
  'note.updateLayout': async ({ service, input }) => {
    await service.note(noteId(input));
    for (const key of ['width', 'height', 'expandedWidth', 'expandedHeight'] as const) {
      const value = input[key];
      if (value === undefined) continue;
      if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) throw new Error(`${key} 需要正数尺寸`);
    }
    if (input.zIndex !== undefined && (typeof input.zIndex !== 'number' || !Number.isFinite(input.zIndex))) throw new Error('zIndex 需要有限数值');
    if (input.groupId !== undefined && input.groupId !== null && typeof input.groupId !== 'string') throw new Error('groupId 需要字符串或 null');
    const row = await service.core.updateLayout(noteId(input), clean(pick(input, ['x', 'y', 'zIndex', 'width', 'height', 'expandedWidth', 'expandedHeight', 'pinned', 'groupId'])));
    return { accepted: true, revision: row.revision };
  },
  'note.archive': async ({ service, input, caller }) => {

    await archiveNote(service, noteId(input));
    return { accepted: true };
  },
  'note.delete': async ({ service, input, caller }) => {
    const id = noteId(input);
    refuseEffectInTrial({...caller,replay:caller.replay || service.replay}, 'note.delete');
    await authorizeEffect(service.core, id, caller, {proposal:externalRpcProposal(id,'note.delete',input,'删除便笺')});
    await deleteNote(service, id, { buildingOnly: input.buildingOnly, dataRoot: service.dataRoot });
    return { accepted: true };
  },
  'note.pause': async ({ service, input, caller }) => { await service.core.pauseFollowing(noteId(input)); await service.engine?.pause(noteId(input)); return { accepted: true }; },
  'note.resume': async ({ service, input, caller }) => {

    await service.core.resumeFollowing(noteId(input));
    try { await service.engine?.resume(noteId(input)); }
    catch (error) { await service.core.pauseFollowing(noteId(input)); throw error; }
    return { accepted: true };
  },
  'note.restore': async ({ service, input }) => {
    const id = noteId(input);
    await makeNoteVisible(service, id, 'restore', async (mode, changed) => {
      if (mode === 'place' || !changed) {
        await service.engine?.resume(id);
        return;
      }
      const resumed = await service.core.resumeFollowing(id, { skipMissed: true });
      try { await service.engine?.resume(id); }
      catch (error) {
        try {
          const paused = await service.core.pauseFollowing(id, { expectedRevision: resumed.revision });
          await service.core.updateNote(id, { archived: true, followingPaused: true }, { expectedRevision: paused.revision });
        } catch (rollbackError) {
          throw new AggregateError([error, rollbackError], '便笺恢复失败，状态已被其他操作修改，请重新检查');
        }
        throw error;
      }
    });
    return { accepted: true };
  },
} satisfies DispatchHandlers;

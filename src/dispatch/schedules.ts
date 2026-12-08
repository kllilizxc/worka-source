import { userOrigin } from '../external-actions';
import { soleActiveDesktop } from '../desktops';
import { HttpError } from '../http/status-error';
import { requireScheduleTitle } from '../schedule-title';
import { generationLocale } from '../generation-locale';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { RevisionConflictError } from '../core/store-errors';
import { clean, isObject, optionalText, parseRule, text } from '../service-helpers';
import { isInternalSchedule, scheduleView } from '../view-projections';
import type { DesktopRecord, ScheduleRecord, ScheduleTarget } from '../core/types';
import type { Caller } from '../application/contracts';
import { callerDesktop, requireSameDesktop } from '../note-control';
import type { CoreStore } from '../core/store';
import { RpcError } from '../runtime/rpc';
import type { DispatchHandlers, DispatchServices } from './types';
import { userTimeZone } from '../profile';
import { requestLanguageContext } from '../request-language-context';
import { activeHomeDesktop } from '../home-settings';

function assertUserSchedule(record?: ScheduleRecord) {
  if (!record || !isInternalSchedule(record)) return;
  throw new RpcError('对象的自动触发机制不能作为计划修改、运行或删除，请到所属便笺的“持续跟进”或连线详情的“自动运行”中管理。', 'internal-trigger');
}

async function readUserSchedule(core: CoreStore, id: string) {
  const current = await core.getSchedule(id);
  assertUserSchedule(current?.value);
  return current;
}

/** Resolve every recorded owner; no target identifier is trusted as a desktop. */
export async function scheduleDesktops(service: Pick<DispatchServices, 'core' | 'skillConnections'>, target: ScheduleTarget): Promise<string[]> {
  const {core} = service;
  const values: Array<string | undefined> = [];
  if (target.desktopId) values.push(target.desktopId);
  if (target.noteId) values.push((await core.getNote(target.noteId))?.value.desktopId);
  if (target.sessionId) values.push(await callerDesktop(core, {kind:'agent', sessionId:target.sessionId}));
  if (target.connectionId) values.push((await service.skillConnections.get(target.connectionId).catch(() => undefined))?.desktopId);
  if (values.some(value => !value)) throw new HttpError(403, '对象不属于当前桌面');
  return [...new Set(values as string[])];
}

export async function authorizeSchedule(service: Pick<DispatchServices, 'core' | 'skillConnections'>, caller: Caller, target?: ScheduleTarget) {
  if (!target || caller.kind !== 'agent' && caller.kind !== 'action') return;
  if (caller.kind === 'action' && !caller.noteId) throw new HttpError(403, '对象不属于当前桌面');
  const desktops = await scheduleDesktops(service, target);
  if (!desktops.length) throw new HttpError(403, '对象不属于当前桌面');
  for (const desktop of desktops) await requireSameDesktop(service.core, caller, desktop);
}

function assertReminderWritable(reminder: unknown, service: Pick<DispatchServices, 'replay'>, caller: Caller) {
  if (reminder && (service.replay || caller.replay || caller.dryRun)) throw new HttpError(403, '试跑或回放不能操作提醒');
}

async function projectSchedule(core: CoreStore, record: ScheduleRecord) {
  const notePaused = record.target.noteId ? Boolean((await core.getNote(record.target.noteId))?.value.followingPaused) : false;
  return scheduleView(record, { notePaused });
}

export const scheduleHandlers = {
  'trigger.cancelJob': async ({ service, input, caller }) => {
    const engine = service.requireEngine();
    if (!engine.cancelManagedJob) throw new Error('Managed task cancellation is unavailable');
    await engine.cancelManagedJob(input.noteId, input.jobId, caller);
    return { accepted: true };
  },
  'schedule.models': ({ service }) => service.native.modelCatalog(),
  'schedule.list': async ({ service, input, caller }) => {
    const scoped = caller.kind === 'agent' || caller.kind === 'action';
    const desktop = scoped ? await callerDesktop(service.core, caller) : undefined;
    if (scoped && !desktop) throw new HttpError(403, '对象不属于当前桌面');
    const rows = (await service.core.listSchedules()).filter(row => !isInternalSchedule(row.value) && (!input.noteId || row.value.target.noteId === input.noteId));
    if (!scoped) return Promise.all(rows.map(row => projectSchedule(service.core, row.value)));
    const matches = await Promise.all(rows.map(async row => {
      try { const owners = await scheduleDesktops(service, row.value.target); return owners.length > 0 && owners.every(owner => owner === desktop); }
      catch { return false; }
    }));
    return Promise.all(rows.filter((_, index) => matches[index]).map(row => projectSchedule(service.core, row.value)));
  },
  'schedule.upsert': async ({ service, input, caller }) => {
    if (input.rule === undefined && input.when === undefined) {
      const id = text(input.id, 'id');
      if (input.status !== 'paused' && input.status !== 'active') throw new Error('需要指定计划状态');
      const current = await readUserSchedule(service.core, id);
      assertReminderWritable(current?.value.target.reminder, service, caller);
      await authorizeSchedule(service, caller, current?.value.target);
      const setStatus = (expectedRevision: string | null) => input.status === 'paused'
        ? service.core.pauseSchedule(id, { expectedRevision }) : service.core.resumeSchedule(id, { expectedRevision });
      try {
        return projectSchedule(service.core, (await setStatus(current?.revision ?? null)).value);
      } catch (error) {
        if (!(error instanceof RevisionConflictError) || !current) throw error;
        const latest = await service.core.getSchedule(id);
        // A label or dispatch receipt can change without changing the approved operation.
        if (!latest || isInternalSchedule(latest.value)
          || !isDeepStrictEqual({ ...current.value.target, name: undefined }, { ...latest.value.target, name: undefined })
          || !isDeepStrictEqual(current.value.when, latest.value.when)
          || !isDeepStrictEqual(current.value.modelSelection, latest.value.modelSelection)) throw error;
        return projectSchedule(service.core, (await setStatus(latest.revision)).value);
      }
    }
    const key = optionalText(input.id) ?? randomUUID();
    const current = await readUserSchedule(service.core, key);
    assertReminderWritable(input.reminder || current?.value.target.reminder, service, caller);
    if ((input.reminder || current?.value.target.reminder) && input.modelSelection != null) throw new Error('固定提醒不使用模型配置');
    const name = caller.kind === 'agent' && (!current || input.name !== undefined)
      ? requireScheduleTitle(input.name)
      : optionalText(input.name) ?? current?.value.target.name ?? key;
    if (input.modelSelection != null) {
      if (!isObject(input.modelSelection)) throw new Error('无效模型配置');
      const selection = input.modelSelection;
      const catalog = await service.native.modelCatalog();
      const model = catalog.groups.find(group => group.id === selection.provider)?.models.find(model => model.id === selection.model);
      if (!model || (selection.reasoningEffort !== undefined && !model.reasoning?.efforts.some(effort => effort.id === selection.reasoningEffort))) throw new RpcError('该模型或推理级别当前不可用，请刷新模型列表', 'model-selection-unavailable');
    }
    const requestedLocale = generationLocale(input.locale ?? caller.locale);
    const source = caller.sessionId ? (await service.core.getSession(caller.sessionId))?.value : undefined;
    const locale = current?.value.target.locale ?? requestedLocale ?? source?.locale;
    const languageContext = current?.value.target.languageContext ?? await requestLanguageContext(service.core, caller,
      service.native?.requestUserText?.bind(service.native));
    const noteId = input.noteId === null ? undefined : optionalText(input.noteId) ?? current?.value.target.noteId ?? caller.noteId;
    const action = optionalText(input.action) ?? current?.value.target.action;
    await authorizeSchedule(service, caller, current?.value.target);
    const connectionId = input.connectionId === null ? undefined : optionalText(input.connectionId) ?? current?.value.target.connectionId;
    let desktopId: string | undefined;
    if (!noteId && !connectionId && !current?.value.target.sessionId) {
      desktopId = current?.value.target.desktopId ?? source?.desktopId
        ?? (source?.noteId ? (await service.core.getNote(source?.noteId))?.value.desktopId : undefined);
      if (input.desktopId && input.desktopId !== desktopId) {
        if (desktopId) throw new RpcError('计划所属桌面与指定桌面不一致', 'schedule-desktop-mismatch');
        desktopId = await service.desktops.resolve(input.desktopId, caller);
      }
      desktopId ??= await soleActiveDesktop(service.core);
      if (desktopId && (await service.core.readRecord<DesktopRecord>('desktops', desktopId))?.value.archived) throw new HttpError(409, '桌面已归档');
    }
    await authorizeSchedule(service, caller, {noteId, action, connectionId, desktopId, sessionId:current?.value.target.sessionId});
    const effectivePrompt = input.prompt === null ? undefined : optionalText(input.prompt) ?? current?.value.target.prompt;
    const effectiveModelSelection = input.modelSelection === undefined ? current?.value.modelSelection : input.modelSelection;
    const callerIsHome = Boolean(caller.kind === 'agent' && caller.sessionId && await activeHomeDesktop(service.core, caller.sessionId));
    const home = input.home === null
      ? undefined
      : typeof input.home === 'boolean'
        ? input.home
        : current?.value.target.home ?? (callerIsHome && Boolean(desktopId && effectivePrompt && !noteId && !connectionId && !current?.value.target.sessionId && effectiveModelSelection == null) ? true : undefined);
    const when = isObject(input.when) ? input.when : parseRule(text(input.rule, 'rule'), optionalText(input.timeZone) ?? await userTimeZone(service.core));
    const row = await service.core.upsertSchedule(key, clean({ when, modelSelection: input.modelSelection, target: { ...current?.value.target, home, reminder: input.reminder === null ? undefined : input.reminder ?? current?.value.target.reminder, locale, languageContext, name, desktopId, noteId, prompt: effectivePrompt, action, query: input.query === null ? undefined : optionalText(input.query) ?? current?.value.target.query, connectionId, input: input.input === undefined ? current?.value.target.input : input.input }, paused: input.draft === true || (input.status === undefined && input.paused === undefined ? current?.value.paused ?? false : input.status === 'paused' || input.paused === true), notify: current?.value.notify ?? ['changed', 'needs-input', 'failed'], draft: input.draft === true && !current ? true : undefined }), { expectedRevision: current?.revision ?? null, scheduleUserOrigin: await userOrigin(service.core, caller), reevaluateScheduleOrigin: input.reminder !== undefined || input.noteId !== undefined || input.action !== undefined || input.input !== undefined });
    return projectSchedule(service.core, row.value);
  },
  'schedule.run': async ({ service, input, caller }) => {
    const id = text(input.scheduleId, 'scheduleId');
    const current = await readUserSchedule(service.core, id);
    assertReminderWritable(current?.value.target.reminder, service, caller);
    await authorizeSchedule(service, caller, current?.value.target);
    if (!service.scheduler) throw new Error('计划引擎尚未就绪');
    return projectSchedule(service.core, (await service.scheduler.runNow(id, { expectedRevision: current?.revision ?? null })).value);
  },
  'schedule.retry': async ({ service, input, caller }) => {
    const id = text(input.scheduleId, 'scheduleId');
    const current = await readUserSchedule(service.core, id);
    assertReminderWritable(current?.value.target.reminder, service, caller);
    await authorizeSchedule(service, caller, current?.value.target);
    if (!service.scheduler) throw new Error('计划引擎尚未就绪');
    const row = await service.scheduler.retrySchedule(id, { expectedRevision: current?.revision ?? null });
    return projectSchedule(service.core, row.value);
  },
  'schedule.delete': async ({ service, input, caller }) => {
    const id = text(input.scheduleId, 'scheduleId');
    const current = await readUserSchedule(service.core, id);
    assertReminderWritable(current?.value.target.reminder, service, caller);
    await authorizeSchedule(service, caller, current?.value.target);
    await service.core.deleteSchedule(id, { expectedRevision: current?.revision ?? null });
    return { accepted: true };
  },
} satisfies DispatchHandlers;

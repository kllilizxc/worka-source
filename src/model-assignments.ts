import type { NoteIcon, NotePaletteId } from '@dsh-workbench/runtime/internal';
import type { DesktopRecord, NoteRecord, ScheduleModel, ScheduleRecord } from './core/types';
import type { DispatchServices } from './dispatch/types';
import type { SkillConnectionRecord } from './skill-connection-model';
import type { ObjectAgentRecord } from './object-agents';
import { readModelPreferences } from './model-preferences';
import { resolveModelPreferenceValue } from './model-preference';
import { readConnectionModelSetting, updateConnectionModelSetting } from './connection-model-settings';
import { isInternalSchedule } from './view-projections';
import { RpcError } from './runtime/rpc';

export type ModelAssignmentKind = 'note' | 'connection' | 'schedule' | 'agent';
export interface ModelAssignmentSnapshot {
  modelSelection: ScheduleModel | null;
  revision: string;
  sessionId?: string;
  currentModel?: ScheduleModel;
  requiresHandoff?: boolean;
  fallbackCount?: number;
}
export interface ModelAssignment extends ModelAssignmentSnapshot {
  kind: ModelAssignmentKind;
  id: string;
  title: string;
  desktopId?: string;
  desktopName?: string;
  icon?: NoteIcon | null;
  paletteId?: NotePaletteId;
  color?: string;
  inheritedModel: ScheduleModel;
  inheritedRole?: 'note' | 'connection' | 'global';
  parent?: { kind: 'note' | 'connection'; id: string };
}
export interface ModelAssignmentUpdate {
  kind: ModelAssignmentKind;
  id: string;
  modelSelection: ScheduleModel | null;
  baseRevision: string;
}
type Host = Pick<DispatchServices, 'core' | 'native' | 'objectAgents'>;

async function agentSettings(core: Host['core']) {
  const rows = [];
  for await (const row of core.scanRecords<ObjectAgentRecord>('records', { prefix: 'object-agent:' })) rows.push(row);
  return rows;
}

/** Managed wakeups use their owning object's setting; reminders never call a model. */
function configurableSchedule(schedule: ScheduleRecord) {
  return !isInternalSchedule(schedule) && schedule.target.reminder === undefined
    && !schedule.target.agentConnectionId && !schedule.target.agentObjectId;
}

/** Read stored identities only: opening settings must not start notes or create conversations. */
export async function listModelAssignments({ core, native }: Pick<Host, 'core' | 'native'>): Promise<{ items: ModelAssignment[] }> {
  const [notes, connections, schedules, agents, desktops, preferences, catalog] = await Promise.all([
    core.listNotes({ includeArchived: true }),
    core.listRecords<SkillConnectionRecord>('connections', { where: row => row.schemaVersion === 2 && !row.archived }),
    core.listSchedules(),
    agentSettings(core),
    core.listRecords<DesktopRecord>('desktops'),
    readModelPreferences(core), native.modelCatalog(),
  ]);
  const currentCatalog = { ...catalog, default: native.defaultModel() };
  const defaults = {
    global: currentCatalog.default,
    note: resolveModelPreferenceValue(preferences.note.preference, currentCatalog),
    connection: resolveModelPreferenceValue(preferences.connection.preference, currentCatalog),
  };
  const desktopNames = new Map(desktops.map(row => [row.key, row.value.name]));
  const noteRows = new Map(notes.map(row => [row.key, row]));
  const desktopIdentity = (desktopId?: string) => desktopId
    ? { desktopId, desktopName: desktopNames.get(desktopId) ?? desktopId } : {};
  const noteIdentity = (note: NoteRecord) => ({
    icon: note.icon, paletteId: note.paletteId, color: note.color, ...desktopIdentity(note.desktopId),
  });
  const items: ModelAssignment[] = notes.map(({ key, value, revision }) => ({
    kind: 'note', id: key, title: value.name, ...noteIdentity(value),
    modelSelection: value.sessionModel ?? null, revision,
    inheritedModel: defaults.note, inheritedRole: 'note',
  }));
  const connectionItems = await Promise.all(connections.map(async ({ key, value }): Promise<ModelAssignment> => ({
    kind: 'connection', id: key, title: value.name, ...desktopIdentity(value.desktopId),
    ...await readConnectionModelSetting(core, native, key),
    inheritedModel: defaults.connection, inheritedRole: 'connection',
  })));
  items.push(...connectionItems);
  const connectionRows = new Map(connectionItems.map(row => [row.id, row]));
  const noteItems = new Map(items.filter(row => row.kind === 'note').map(row => [row.id, row]));
  const owner = (kind: 'note' | 'connection', id: string) => kind === 'note'
    ? noteItems.get(id) : connectionRows.get(id);
  for (const { key, value, revision } of schedules) {
    if (!configurableSchedule(value)) continue;
    const parent = value.target.noteId ? { kind: 'note' as const, id: value.target.noteId } : undefined;
    const inherited = parent && owner(parent.kind, parent.id);
    items.push({
      kind: 'schedule', id: key, title: value.target.name ?? key, modelSelection: value.modelSelection ?? null, revision,
      ...(inherited ? { icon: inherited.icon, paletteId: inherited.paletteId, color: inherited.color,
        desktopId: inherited.desktopId, desktopName: inherited.desktopName } : desktopIdentity(value.target.desktopId)),
      inheritedModel: inherited ? inherited.modelSelection ?? inherited.inheritedModel : defaults.global,
      inheritedRole: inherited ? inherited.inheritedRole : 'global', ...(parent ? { parent } : {}),
    });
  }
  for (const { key, value, revision } of agents) {
    if (!value.object || !['note', 'connection'].includes(value.object.kind)
      || key !== `object-agent:${value.object.kind}:${value.object.id}`) continue;
    const inherited = owner(value.object.kind, value.object.id);
    if (!inherited || value.object.kind === 'note' && noteRows.get(value.object.id)?.value.archived) continue;
    items.push({
      kind: 'agent', id: key, title: inherited.title, parent: value.object,
      icon: inherited.icon, paletteId: inherited.paletteId, color: inherited.color,
      desktopId: inherited.desktopId, desktopName: inherited.desktopName,
      modelSelection: value.definition.model ?? null, revision,
      inheritedModel: inherited.modelSelection ?? inherited.inheritedModel, inheritedRole: inherited.inheritedRole,
      fallbackCount: value.definition.modelFallbacks?.length ?? 0,
    });
  }
  return { items };
}

/** Change one owned setting with its revision; never rewrite schedules or start work here. */
export async function updateModelAssignment(service: Host, input: ModelAssignmentUpdate): Promise<ModelAssignmentSnapshot> {
  const { core, native } = service;
  const selection = input.modelSelection === null ? null : {
    provider: input.modelSelection.provider, model: input.modelSelection.model,
    ...(input.modelSelection.reasoningEffort === undefined ? {} : { reasoningEffort: input.modelSelection.reasoningEffort }),
  };
  if (selection !== null) {
    const catalog = await native.modelCatalog();
    const model = catalog.groups.find(group => group.id === selection.provider)?.models.find(model => model.id === selection.model);
    if (!model || selection.reasoningEffort !== undefined && !model.reasoning?.efforts.some(effort => effort.id === selection.reasoningEffort))
      throw new RpcError('该模型或推理级别当前不可用，请刷新模型列表', 'model-selection-unavailable');
  }
  if (input.kind === 'note') {
    const row = await core.updateNote(input.id, { sessionModel: selection }, { expectedRevision: input.baseRevision || null });
    return { modelSelection: row.value.sessionModel ?? null, revision: row.revision };
  }
  if (input.kind === 'connection') {
    const connection = await core.readRecord<SkillConnectionRecord>('connections', input.id);
    if (!connection || connection.value.schemaVersion !== 2 || connection.value.archived) throw new Error('找不到可用连线');
    return updateConnectionModelSetting(core, native, input.id, selection, input.baseRevision);
  }
  if (input.kind === 'schedule') {
    const existing = await core.getSchedule(input.id);
    if (!existing || !configurableSchedule(existing.value)) throw new Error('此计划的模型由所属对象管理');
    const row = await core.updateSchedule(input.id, { modelSelection: selection }, { expectedRevision: input.baseRevision || null });
    return { modelSelection: row.value.modelSelection ?? null, revision: row.revision };
  }
  const existing = await core.readRecord<ObjectAgentRecord>('records', input.id);
  if (!existing || input.id !== `object-agent:${existing.value.object.kind}:${existing.value.object.id}`) throw new Error('找不到持续跟进配置');
  const snapshot = await service.objectAgents.updateModel(existing.value.object, selection, input.baseRevision, { kind: 'user' });
  return { ...snapshot, fallbackCount: selection === null ? 0 : existing.value.definition.modelFallbacks?.length ?? 0 };
}

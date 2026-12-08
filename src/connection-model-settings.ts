import type { CoreStore } from './core/store';
import { RevisionConflictError } from './core/store-errors';
import type { RecordSnapshot, ScheduleModel } from './core/types';
import { sameModelSelection, type PreferenceCatalog } from './model-preference';
import { resolveRoleModel } from './model-preferences';
import { isRelayProvider } from './relay-context';
import { RpcError } from './runtime/rpc';
import type { SkillConnectionRecord } from './skill-connection-model';
import { connectionSession } from './skill-connection-session';

export interface StoredConnectionModelSetting { modelSelection: ScheduleModel | null }
export interface ConnectionModelSetting extends StoredConnectionModelSetting {
  revision: string;
  sessionId?: string;
  currentModel?: ScheduleModel;
  requiresHandoff?: boolean;
}
type Native = {
  defaultModel(): ScheduleModel;
  modelCatalog(): Promise<PreferenceCatalog>;
  recordedModel?(sessionId: string): Promise<ScheduleModel | undefined>;
  sessionHeader?(sessionId: string): Promise<{ agentPreset?: unknown } | undefined>;
};
export const connectionModelSettingKey = (connectionId: string) => `connection-session-model:${connectionId}`;
export const connectionModelBackend = (provider: unknown) => isRelayProvider(provider) ? provider : undefined;

/** Only historical sessions without an explicit object policy need this ownership check. */
export function connectionDefaultOwnsModel(current: ScheduleModel | undefined, applied: ScheduleModel | undefined, desired: ScheduleModel, global: ScheduleModel) {
  return !current || sameModelSelection(current, desired) || sameModelSelection(current, applied) || sameModelSelection(current, global);
}

/** Creation records the selection it actually applied, not a later global value. */
export async function rememberConnectionModelDefault(core: Pick<CoreStore, 'readRecord' | 'writeRecord'>, sessionId: string, model: ScheduleModel): Promise<void> {
  const key = `connection-model-default:${sessionId}`;
  if (await core.readRecord('records', key)) return;
  try { await core.writeRecord('records', key, { model }, { expectedRevision: null }); }
  catch (error) { if (!(error instanceof RevisionConflictError)) throw error; }
}

/** Preserve known inheritance while the user changes its default, without changing object-setting revisions. */
export async function preserveConnectionDefaultOwnership(core: CoreStore, native: Native): Promise<void> {
  const relations = await core.listRecords<SkillConnectionRecord>('connections', { where: value => value.schemaVersion === 2 && !value.archived });
  if (!relations.length) return;
  const global = native.defaultModel();
  const desired = await resolveRoleModel(core, { defaultModel: () => global, modelCatalog: () => native.modelCatalog() }, 'connection');
  for (const relation of relations) {
    if (await core.readRecord('states', connectionModelSettingKey(relation.key))) continue;
    const sessionId = await connectionSession(core, relation.key);
    const session = await core.getSession(sessionId);
    if (!session || session.value.nativeCreationPending) continue;
    const key = `connection-model-default:${sessionId}`;
    const [current, applied] = await Promise.all([
      native.recordedModel ? native.recordedModel(sessionId).catch(() => undefined) : undefined,
      core.readRecord<{ model: ScheduleModel }>('records', key),
    ]);
    if (!current || !connectionDefaultOwnsModel(current, applied?.value.model, desired, global)
      || sameModelSelection(current, applied?.value.model)) continue;
    try { await core.writeRecord('records', key, { model: current }, { expectedRevision: applied?.revision ?? null }); }
    catch (error) { if (!(error instanceof RevisionConflictError)) throw error; }
  }
}

export async function resolveConnectionModel(core: Pick<CoreStore, 'readRecord'>, native: Pick<Native, 'defaultModel' | 'modelCatalog'>, connectionId: string): Promise<ScheduleModel> {
  const saved = await core.readRecord<StoredConnectionModelSetting>('states', connectionModelSettingKey(connectionId));
  return saved?.value.modelSelection ?? resolveRoleModel(core, native, 'connection');
}

async function requireConnection(core: Pick<CoreStore, 'readRecord'>, connectionId: string) {
  const relation = await core.readRecord<SkillConnectionRecord>('connections', connectionId);
  if (!relation || relation.value.schemaVersion !== 2 || relation.value.archived) throw new Error('找不到可修改的 Skill 连线');
}

async function snapshot(core: CoreStore, native: Native, connectionId: string, saved: Pick<RecordSnapshot<StoredConnectionModelSetting>, 'value' | 'revision'> | undefined): Promise<ConnectionModelSetting> {
  const id = await connectionSession(core, connectionId);
  const session = await core.getSession(id);
  const hasNative = Boolean(session && !session.value.nativeCreationPending);
  const [current, applied, desired] = await Promise.all([
    hasNative && native.recordedModel ? native.recordedModel(id).catch(() => undefined) : undefined,
    !saved && session ? core.readRecord<{ model: ScheduleModel }>('records', `connection-model-default:${id}`) : undefined,
    saved?.value.modelSelection ?? resolveRoleModel(core, native, 'connection'),
  ]);
  // An unclassified old native choice remains visible as a concrete model. Reading
  // settings never rewrites it or claims that it already follows today's default.
  const modelSelection = saved ? saved.value.modelSelection
    : connectionDefaultOwnsModel(current, applied?.value.model, desired, native.defaultModel()) ? null : current!;
  const effective = modelSelection ?? desired;
  const header = hasNative && native.sessionHeader ? await native.sessionHeader(id).catch(() => undefined) : undefined;
  return {
    modelSelection, revision: saved?.revision ?? '',
    ...(session ? { sessionId: id } : {}), ...(current ? { currentModel: current } : {}),
    requiresHandoff: Boolean(header && connectionModelBackend(header.agentPreset) !== connectionModelBackend(effective.provider)),
  };
}

export async function readConnectionModelSetting(core: CoreStore, native: Native, connectionId: string): Promise<ConnectionModelSetting> {
  await requireConnection(core, connectionId);
  return snapshot(core, native, connectionId, await core.readRecord<StoredConnectionModelSetting>('states', connectionModelSettingKey(connectionId)));
}

/** Existing automatic work inherits the same legacy choice shown in settings. */
export async function resolveConnectionRunModel(core: CoreStore, native: Native, connectionId: string): Promise<ScheduleModel> {
  const setting = await readConnectionModelSetting(core, native, connectionId);
  return setting.modelSelection ?? resolveRoleModel(core, native, 'connection');
}

export async function updateConnectionModelSetting(core: CoreStore, native: Native, connectionId: string, modelSelection: ScheduleModel | null, baseRevision: string): Promise<ConnectionModelSetting> {
  await requireConnection(core, connectionId);
  const selection = modelSelection && { provider: modelSelection.provider, model: modelSelection.model,
    ...(modelSelection.reasoningEffort === undefined ? {} : { reasoningEffort: modelSelection.reasoningEffort }) };
  if (selection) {
    const catalog = await native.modelCatalog();
    const model = catalog.groups.find(group => group.id === selection.provider)?.models.find(model => model.id === selection.model);
    if (!model || selection.reasoningEffort !== undefined && !model.reasoning?.efforts.some(effort => effort.id === selection.reasoningEffort))
      throw new RpcError('该模型或推理级别当前不可用，请刷新模型列表', 'model-selection-unavailable');
  }
  // Read fallible native status before the write, so a successful save always has
  // a complete acknowledgement. Reset-to-default does not require a live provider.
  const value = { modelSelection: selection };
  const view = await snapshot(core, native, connectionId, { value, revision: baseRevision });
  const row = await core.writeRecord('states', connectionModelSettingKey(connectionId), value, { expectedRevision: baseRevision || null });
  return { ...view, revision: row.revision };
}

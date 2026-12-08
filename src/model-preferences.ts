import type { CoreStore } from './core/store';
import type { ScheduleModel } from './core/types';
import { RpcError } from './runtime/rpc';
import { preferenceModel, preferenceUnavailable, resolveModelPreferenceValue, storedModelPreference,
  type ModelPreference, type ModelPreferenceSnapshot, type ModelPreferences, type ModelRole, type PreferenceCatalog } from './model-preference';

const keys: Record<ModelRole, string> = {
  recommendation: 'recommendation-model', connection: 'connection-model', note: 'note-model', decisions: 'decisions-model',
};
type Reader = Pick<CoreStore, 'readRecord'>;
type ModelHost = { defaultModel(): ScheduleModel; modelCatalog(): Promise<PreferenceCatalog> };

export async function readModelPreference(core: Reader, role: ModelRole): Promise<ModelPreferenceSnapshot> {
  const row = await core.readRecord<unknown>('states', keys[role]);
  return { preference: storedModelPreference(row?.value, role), revision: row?.revision ?? '' };
}
export async function readModelPreferences(core: Reader): Promise<ModelPreferences> {
  const [recommendation, connection, note, decisions] = await Promise.all([
    readModelPreference(core, 'recommendation'), readModelPreference(core, 'connection'), readModelPreference(core, 'note'), readModelPreference(core, 'decisions'),
  ]);
  return { recommendation, connection, note, decisions };
}
export async function updateModelPreference(
  service: { core: Pick<CoreStore, 'writeRecord'>; native: Pick<ModelHost, 'modelCatalog'> },
  role: ModelRole, preference: ModelPreference, baseRevision: string,
): Promise<ModelPreferenceSnapshot> {
  const snapshot = structuredClone(preference);
  const issue = preferenceUnavailable(snapshot, await service.native.modelCatalog());
  // Reset-to-inherit remains possible while a provider is offline.
  if (issue && !(snapshot.model === null && typeof snapshot.effort === 'string'))
    throw new RpcError(issue, 'model-selection-unavailable');
  const row = await service.core.writeRecord('states', keys[role], { model: snapshot.model, effort: snapshot.effort }, { expectedRevision: baseRevision || null });
  return { preference: snapshot, revision: row.revision };
}

export async function resolveRoleModel(core: Reader, native: ModelHost, role: ModelRole): Promise<ScheduleModel> {
  const { preference } = await readModelPreference(core, role);
  const catalog = await native.modelCatalog();
  return resolveModelPreferenceValue(preference, { ...catalog, default: native.defaultModel() });
}

export async function resolveAvailableRoleModel(core: Reader, native: ModelHost, role: ModelRole): Promise<ScheduleModel | undefined> {
  const { preference } = await readModelPreference(core, role);
  const catalog = await native.modelCatalog();
  if (!preferenceModel(preference, catalog)) return undefined;
  return resolveModelPreferenceValue(preference, { ...catalog, default: native.defaultModel() });
}

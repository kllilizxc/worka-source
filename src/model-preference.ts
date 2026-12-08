import type { ScheduleModel } from './core/types';

export type ModelRole = 'recommendation' | 'connection' | 'note' | 'decisions';
export type ModelEffort = 'inherit' | 'second' | 'lowest' | { id: string };
export interface ModelPreference {
  model: Pick<ScheduleModel, 'provider' | 'model'> | null;
  effort: ModelEffort;
}
export interface ModelPreferenceSnapshot { preference: ModelPreference; revision: string }
export type ModelPreferences = Record<ModelRole, ModelPreferenceSnapshot>;
export interface PreferenceCatalog {
  default: ScheduleModel;
  groups: readonly { id: string; name?: string; models: readonly {
    id: string; name?: string;
    reasoning?: { efforts: readonly { id: string; name?: string }[]; defaultEffort?: string };
  }[] }[];
}

export function defaultModelPreference(role: ModelRole): ModelPreference {
  return { model: null, effort: role === 'connection' ? 'second' : role === 'decisions' ? 'lowest' : 'inherit' };
}

/** Keep the existing recommendation record readable; no startup data rewrite. */
export function storedModelPreference(value: unknown, role: ModelRole): ModelPreference {
  if (!value || typeof value !== 'object') return defaultModelPreference(role);
  const stored = value as { model?: ScheduleModel | null; effort?: ModelEffort };
  const model = stored.model && typeof stored.model.provider === 'string' && typeof stored.model.model === 'string'
    ? { provider: stored.model.provider, model: stored.model.model } : null;
  const effort = stored.effort === 'inherit' || stored.effort === 'second' || stored.effort === 'lowest'
    || stored.effort && typeof stored.effort === 'object' && typeof stored.effort.id === 'string'
    ? stored.effort : stored.model?.reasoningEffort ? { id: stored.model.reasoningEffort } : 'inherit';
  return { model, effort };
}

/** "Second" means Medium where advertised, not Low after None/Minimal. */
export function secondReasoningEffort(efforts: readonly { id: string }[]): string | undefined {
  const medium = efforts.find(item => item.id.toLowerCase() === 'medium');
  if (medium) return medium.id;
  const thinking = efforts.filter(item => !['none', 'off', 'disabled', 'minimal'].includes(item.id.toLowerCase()));
  return (thinking[1] ?? thinking[0] ?? efforts.find(item => item.id.toLowerCase() === 'minimal'))?.id;
}

export function preferenceModel(preference: ModelPreference, catalog: PreferenceCatalog) {
  const selected = preference.model ?? catalog.default;
  return catalog.groups.find(group => group.id === selected.provider)?.models.find(model => model.id === selected.model);
}

/** Resolve the same selection in the panel and in execution; never switch models as a fallback. */
export function resolveModelPreferenceValue(preference: ModelPreference, catalog: PreferenceCatalog): ScheduleModel {
  const selected = preference.model ?? catalog.default;
  const model = preferenceModel(preference, catalog);
  const efforts = model?.reasoning?.efforts ?? [];
  let effort: string | undefined;
  if (preference.effort === 'inherit') effort = preference.model ? undefined : catalog.default.reasoningEffort;
  else if (preference.effort === 'second') effort = secondReasoningEffort(efforts);
  else if (preference.effort === 'lowest') effort = efforts[0]?.id;
  else effort = preference.effort.id;
  // A changed global model may expose different effort IDs. Leave its native
  // default intact rather than send a made-up level or silently choose another model.
  if (effort !== undefined && model && !efforts.some(item => item.id === effort)) effort = undefined;
  return { provider: selected.provider, model: selected.model, ...(effort === undefined ? {} : { reasoningEffort: effort }) };
}

export function preferenceUnavailable(preference: ModelPreference, catalog: PreferenceCatalog): string | undefined {
  const entry = preferenceModel(preference, catalog);
  if (!entry) return '模型当前不可用，请刷新模型列表';
  const effort = preference.effort;
  if (typeof effort === 'object' && !entry.reasoning?.efforts.some(item => item.id === effort.id))
    return '该思考强度当前不可用，请重新选择';
  return undefined;
}

export function sameModelSelection(left: ScheduleModel | undefined, right: ScheduleModel | undefined): boolean {
  return left?.provider === right?.provider && left?.model === right?.model && left?.reasoningEffort === right?.reasoningEffort;
}

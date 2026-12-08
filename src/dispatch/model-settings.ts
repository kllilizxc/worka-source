import { RpcError } from '../runtime/rpc';
import { readModelPreferences, updateModelPreference } from '../model-preferences';
import { listModelAssignments, updateModelAssignment } from '../model-assignments';
import { preserveConnectionDefaultOwnership } from '../connection-model-settings';
import type { DispatchHandlers } from './types';

export const modelSettingsHandlers = {
  'decisions.settings.get': ({ service }) => service.decisions.status(),
  'decisions.settings.save': ({ service, input }) => service.decisions.save(input),
  'decisions.key.set': ({ service, input }) => service.decisions.setKey(input.key),
  'decisions.test': ({ service }) => service.decisions.test(),
  'model.preferences.get': ({ service }) => readModelPreferences(service.core),
  'model.preferences.update': async ({ service, input }) => {
    if (input.role === 'connection') await preserveConnectionDefaultOwnership(service.core, service.native);
    return updateModelPreference(service, input.role, input.preference, input.baseRevision);
  },
  'model.assignments.list': ({ service }) => listModelAssignments(service),
  'model.assignments.update': ({ service, input }) => updateModelAssignment(service, input),
  'model.settings.get': ({ service }) => service.native.modelSettings(),
  'model.settings.update': async ({ service, input }) => {
    try { await service.native.validateModelSelection(input); }
    catch {
      throw new RpcError('该模型或推理级别当前不可用，请刷新模型列表', 'model-selection-unavailable');
    }
    await preserveConnectionDefaultOwnership(service.core, service.native);
    await service.native.saveDefaultModel(input);
    return { saved: true as const };
  },
} satisfies DispatchHandlers;

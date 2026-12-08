import type { CoreStore } from './core/store';
import type { HarnessAdapter } from './harness';
import type { ScheduleModel } from './core/types';
import { sameModelSelection } from './model-preference';
import { resolveRoleModel } from './model-preferences';
import { connectionDefaultOwnsModel, connectionModelBackend, connectionModelSettingKey, type StoredConnectionModelSetting } from './connection-model-settings';

type Store = Pick<CoreStore, 'readRecord' | 'writeRecord'>;
type Native = Pick<HarnessAdapter, 'defaultModel' | 'modelCatalog' | 'recordedModel' | 'sessionHeader' | 'selectModel' | 'isRunning' | 'hasQueuedInput'>
  & Partial<Pick<HarnessAdapter, 'sessionSwitches'>>;

/** Apply the connection's saved choice before new idle work, never replaying accepted input. */
export async function applyConnectionModelDefault(core: Store, native: Native, sessionId: string, connectionId?: string): Promise<void> {
  if (native.isRunning(sessionId) || native.hasQueuedInput(sessionId)) return;
  const key = `connection-model-default:${sessionId}`;
  const setting = connectionId ? await core.readRecord<StoredConnectionModelSetting>('states', connectionModelSettingKey(connectionId)) : undefined;
  const [current, applied, desired] = await Promise.all([
    native.recordedModel(sessionId), core.readRecord<{ model: ScheduleModel }>('records', key),
    setting?.value.modelSelection ?? resolveRoleModel(core, native, 'connection'),
  ]);
  if (!setting && !connectionDefaultOwnsModel(current, applied?.value.model, desired, native.defaultModel())) return;
  // Selecting a different Relay backend on a started conversation requires a real context handoff.
  // Unstarted blank sessions have no history and switch their preset in place via selectModel.
  const header = await native.sessionHeader(sessionId);
  const crossBackend = connectionModelBackend(header.agentPreset) !== connectionModelBackend(desired.provider);
  if (crossBackend && (!native.sessionSwitches || await native.sessionSwitches.hasStartedTurns(sessionId))) {
    throw new Error('连线模型设置已保存；请打开连线对话，在模型菜单中完成新模型的接续，再处理后续事件。');
  }
  if (native.isRunning(sessionId) || native.hasQueuedInput(sessionId)) return;
  if (crossBackend || !sameModelSelection(current, desired)) {
    try { await native.selectModel(sessionId, desired); }
    catch (error) {
      if (crossBackend) {
        throw new Error('连线模型设置已保存；请打开连线对话，在模型菜单中完成新模型的接续，再处理后续事件。', { cause: error });
      }
      throw error;
    }
  }
  if (!sameModelSelection(applied?.value.model, desired))
    await core.writeRecord('records', key, { model: desired }, { expectedRevision: applied?.revision ?? null });
}

import type { NoteInitialization, NoteReadiness } from '@dsh-workbench/runtime/internal';
import { ui } from './ui-copy';

export function initializationState(value: NoteReadiness): NoteInitialization {
  const blocked = value.missingConfig.length > 0 || value.missingCapabilities.length > 0
    || !!value.prerequisites?.some(item => !item.optional && item.status !== 'verified');
  return value.initialization ?? { state: blocked ? 'required' : 'available', blocked };
}

const pendingOptionalConnection = (value: NoteReadiness) =>
  !!value.prerequisites?.some(item => item.optional && item.status !== 'verified') || (value.missingBindings?.length ?? 0) > 0;

export function needsNoteSetup(value: NoteReadiness): boolean {
  const { state, blocked } = initializationState(value);
  return blocked || (state !== 'available' && state !== 'verified') || pendingOptionalConnection(value) || !!value.prerequisites?.some(item=>item.recoveryRequired);
}

/** Configuration is a preparation fact, not proof that the user's account works. */
export function initializationLabel(value: NoteReadiness): string {
  if(value.prerequisites?.some(item=>item.recoveryRequired))return ui('同步已暂停');
  const initialization = initializationState(value);
  const state = initialization.state;
  if (initialization.blocked && initialization.sessionId && value.prerequisites?.some(item=>item.connection?.configured===false)) return ui('等待设置');
  if (state === 'unverified') return ui('等待真实核验');
  if (pendingOptionalConnection(value) && (state === 'available' || state === 'verified')) return ui('可打开便笺，尚有可选连接待设置');
  if (state === 'verified') return ui('已完成真实核验');
  if (state === 'available') return ui('可打开便笺');
  // A missing backend is usually a provider that one click (or its Agent) installs, not a Worka update.
  return value.missingCapabilities.length ? ui('缺少后台 {p0}', { p0: value.missingCapabilities.join(', ') }) : ui('还差设置');
}

/** Only the click itself is busy; ongoing work belongs to the ordinary conversation. */
export function initializationAction(state: NoteInitialization | undefined, busy: boolean): string {
  if (busy) return ui('正在准备');
  if (state?.sessionId) return ui('继续设置对话');
  return ui('一键初始化');
}

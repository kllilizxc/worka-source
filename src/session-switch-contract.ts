import type { ScheduleModel } from './core/types';

export type SwitchContextMode = 'direct' | 'summary' | 'empty';
export type SwitchChoice = SwitchContextMode | 'cancel';

export type SessionSwitch = {
  id: string;
  targetSessionId: string;
  model: ScheduleModel;
  phase: 'choosing' | 'waiting' | 'preparing' | 'summarizing' | 'starting' | 'committing' | 'completed' | 'failed';
  contextMode?: SwitchContextMode;
  phaseStartedAt?: number;
  error?: string;
  documentPath?: string;
  homeRoleSwitch?: true;
  targetRoleBaseline?: string;
  homeDesktopId?: string;
};
export type SessionContinuation = { sourceSessionId: string; operationId: string; contextMode?: SwitchContextMode };

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionStateMap { workaSessionSwitch: SessionSwitch | null; workaContinuation: SessionContinuation | null }
  interface SessionProjectionMap { workaSessionSwitch: SessionSwitch | null; workaContinuation: SessionContinuation | null }
}

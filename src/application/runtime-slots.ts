import type { CodeEngine } from './contracts';
import type { PreviewManager } from '../preview';
import type { ScheduleEngine } from '../core/scheduler';
import type { MemoryDaydream } from '../memory-daydream';

/** Late plugin-owned attachments, separate from the composition object. */
export interface RuntimeSlots {
  modelSwitches?: Pick<import('./session-model-switch').SessionModelSwitch, 'choose'>
    & Partial<Pick<import('./session-model-switch').SessionModelSwitch, 'switchForSend' | 'requiresHandoff'>>;
  engine?: CodeEngine;
  previews?: PreviewManager;
  scheduler?: ScheduleEngine;
  daydream?: MemoryDaydream;
  attention?: import('../home-attention').HomeAttention;
  replay: boolean;
}

export function withRuntimeSlots<T extends object>(ports: T, slots: RuntimeSlots): Readonly<T & RuntimeSlots> {
  for (const key of ['engine','previews','scheduler','daydream','attention','replay','modelSwitches'] as const) {
    Object.defineProperty(ports, key, { enumerable: true, get: () => slots[key] });
  }
  return Object.freeze(ports) as Readonly<T & RuntimeSlots>;
}

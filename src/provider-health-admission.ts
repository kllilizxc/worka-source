import type { CoreStore } from './core/store';
import type { RecordSnapshot, ScheduleRecord } from './core/types';
import { DAYDREAM_SCHEDULE_ID } from './file-memory';
import { isEnglish } from './generation-locale';
import { readWorkaLocale } from './worka-locale';
import type { ProviderHealth } from './provider-health';

/** Daydream can fan out to multiple routes, so wait for all known providers. */
export async function daydreamAdmissionBlock(
  core: CoreStore,
  health: ProviderHealth,
  schedule: RecordSnapshot<ScheduleRecord>,
  daydream?: Pick<import('./memory-daydream').MemoryDaydream, 'checkWakeDelay'>,
): Promise<string | undefined> {
  if (schedule.value.id !== DAYDREAM_SCHEDULE_ID) return;
  const wakeReason = await daydream?.checkWakeDelay(schedule);
  if (wakeReason) return wakeReason;
  if (!await health.anyOpen()) return;
  return isEnglish(await readWorkaLocale(core))
    ? 'Memory organization is waiting for the model provider to recover.'
    : '记忆整理正在等待模型服务恢复。';
}

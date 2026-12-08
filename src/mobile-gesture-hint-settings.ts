import type { CoreStore } from './core/store';

export const MOBILE_GESTURE_HINT_KEY = 'mobile-gesture-hint';

export async function readMobileGestureHintSeen(core: Pick<CoreStore, 'readRecord'>): Promise<boolean> {
  const row = await core.readRecord<{ seen?: boolean }>('states', MOBILE_GESTURE_HINT_KEY);
  return row?.value?.seen === true;
}

export async function acknowledgeMobileGestureHint(core: Pick<CoreStore, 'writeRecord'>): Promise<{ seen: true }> {
  await core.writeRecord('states', MOBILE_GESTURE_HINT_KEY, { seen: true });
  return { seen: true };
}

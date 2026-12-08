/** Observation timing belongs to adapter diagnostics, not business resource equality. */
export function resourceState(state: any): any {
  const { startedAt, finishedAt, nextSyncAt, syncing, ...business } = state;
  const clean = (value: any): any => {
    if (Array.isArray(value)) return value.map(clean);
    if (!value || typeof value !== 'object') return value;
    const observation = Object.hasOwn(value, 'data') && (Object.hasOwn(value, 'checkedAt') || Object.hasOwn(value, 'attemptedAt'));
    return Object.fromEntries(Object.entries(value).filter(([key]) => !observation || !['checkedAt', 'attemptedAt'].includes(key)).map(([key, item]) => [key, clean(item)]));
  };
  return clean(business);
}

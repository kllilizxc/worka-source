import { createCompactPool, creditCompactIdle, updateCompactPool, type CompactAwakeBudget, type CompactEvent, type CompactPool } from './surface-pool';

/** Only admission changes notify a frame; observer bookkeeping stays outside App. */
export function createCompactAdmissionStore(initialBudget: CompactAwakeBudget) {
  let budget = initialBudget;
  let pool = createCompactPool();
  const poolListeners = new Set<() => void>();
  const listeners = new Map<string, Set<() => void>>();
  const publish = (next: CompactPool, budgetChanged = false) => {
    const previous = pool;
    pool = next;
    if (pool === previous && !budgetChanged) return;
    for (const [id, callbacks] of listeners) {
      if ((previous.frames.get(id)?.awake ?? false) !== (pool.frames.get(id)?.awake ?? false)) {
        for (const callback of callbacks) callback();
      }
    }
    // A shorter idle budget must reschedule expiry even when admission is unchanged.
    for (const listener of poolListeners) listener();
  };
  return {
    getPool: () => pool,
    getBudget: () => budget,
    allowed: (id: string) => pool.frames.get(id)?.awake ?? false,
    subscribePool(listener: () => void) {
      poolListeners.add(listener);
      return () => { poolListeners.delete(listener); };
    },
    subscribe(id: string, listener: () => void) {
      const set = listeners.get(id) ?? new Set();
      set.add(listener);
      listeners.set(id, set);
      return () => { set.delete(listener); if (!set.size) listeners.delete(id); };
    },
    report(event: CompactEvent, held: ReadonlySet<string>, now: number) {
      publish(updateCompactPool(pool, event, held, now, budget.maxAwake, budget.idleMs));
    },
    /** Hidden time does not count towards offscreen expiry. */
    credit(ms: number, held: ReadonlySet<string>, now: number) {
      const credited = creditCompactIdle(pool, ms);
      publish(updateCompactPool(credited, { type: 'reconcile' }, held, now, budget.maxAwake, budget.idleMs));
    },
    setBudget(next: CompactAwakeBudget, held: ReadonlySet<string>, now: number) {
      if (budget.maxAwake === next.maxAwake && budget.idleMs === next.idleMs) return;
      budget = next;
      publish(updateCompactPool(pool, { type: 'reconcile' }, held, now, budget.maxAwake, budget.idleMs), true);
    },
  };
}

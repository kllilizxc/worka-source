import { useCallback, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { frontendAdmission, type FrontendAdmission, type FrontendLease, type FrontendPosition } from './frontend-admission';

/** Eligibility starts a view. Losing viewport eligibility never declares unknown
 * local state safely recoverable. Only explicit close or true retirement releases. */
export function useFrontendAdmission({ owner, generation, requested, enabled = true, immediate, priority = 0, position, ledger = frontendAdmission }: {
  owner: string; generation: string; requested: boolean; enabled?: boolean; immediate?: boolean; priority?: number; position?: () => FrontendPosition | undefined;
  ledger?: FrontendAdmission;
}) {
  const [attempt, setAttempt] = useState(0);
  const [lease, setLease] = useState<FrontendLease>();
  const currentLease = useRef<FrontendLease | undefined>(undefined);
  useLayoutEffect(() => () => { currentLease.current?.release(); currentLease.current = undefined; }, [owner, generation, ledger]);
  useLayoutEffect(() => {
    const current = currentLease.current;
    if (!enabled) { current?.release(); return; }
    if (current?.owner === owner && current.generation === generation && current.state === 'admitted') return;
    if (!requested) { current?.release(); currentLease.current = undefined; setLease(undefined); return; }
    current?.release();
    const next = ledger.request({ owner, generation, immediate, priority, position });
    currentLease.current = next; setLease(next);
    // Eligibility can cancel a queued preload, but not a retained instance.
  }, [owner, generation, requested, enabled, ledger, attempt, immediate, priority, position]);
  const subscribe = useCallback((listener: () => void) => lease?.subscribe(listener) ?? (() => {}), [lease]);
  const read = useCallback(() => lease?.state, [lease]);
  const state = useSyncExternalStore(subscribe, read, read);
  const current = enabled && lease?.owner === owner && lease.generation === generation;
  return { admitted: Boolean(current && state === 'admitted'), waiting: Boolean(enabled && requested && (!current || state === 'waiting' || state === 'rejected')),
    retry: useCallback(() => { if (lease?.state !== 'admitted') setAttempt(value => value + 1); }, [lease]),
    ready: useCallback(() => lease?.ready(), [lease]), release: useCallback(() => lease?.release(), [lease]), lease, ledger };
}

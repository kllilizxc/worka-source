import { useRef, useSyncExternalStore } from 'react';
import { defaultWorkbenchClient } from './api';
import { useWorkbenchClient } from './connection-context';
import { getStartupState, subscribeStartup } from './startup-state';

/** A restored working set is readable before its current identity is admitted. */
export function useWorkbenchOnline() {
  const client = useWorkbenchClient();
  const state = useSyncExternalStore(subscribeStartup, getStartupState, getStartupState);
  return client !== defaultWorkbenchClient || state.phase === 'online';
}

/** A warm outage must never unmount the document that owns a user's input. */
export function useColdRecovery() {
  const online = useWorkbenchOnline();
  const started = useRef(false);
  if (online) started.current = true;
  return !online && !started.current;
}

import { useCallback, useInsertionEffect, useRef, useState } from 'react';
import { actionError } from './action-binding';

/** Local UI/read work only. Business writes use useMutation and its durable receipts. */
export function useAsyncOperation() {
  const [count, setCount] = useState(0);
  const [error, setError] = useState<Error>();
  const mounted = useRef(true);
  useInsertionEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const run = useCallback(async <T,>(operation: () => Promise<T>): Promise<T | undefined> => {
    setCount(value => value + 1); setError(undefined);
    try { return await operation(); }
    catch (cause) { if (mounted.current && !(cause instanceof Error && cause.name === 'AbortError')) setError(actionError(cause)); return undefined; }
    finally { if (mounted.current) setCount(value => value - 1); }
  }, []);
  const clearError = useCallback(() => setError(undefined), []);
  return { run, pending: count > 0, error, clearError };
}

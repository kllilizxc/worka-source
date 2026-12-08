import { useEffect, useState } from 'react';
import type { ResourceClient } from './resource-client';
import { errorMessage } from './view-model';

/** One resource value kept current; `input` null means nothing to read yet. */
export function useResourceValue<T>(client: ResourceClient | undefined, name: string, input: Record<string, string | number> | null) {
  const key = input ? JSON.stringify(input) : '';
  const [state, setState] = useState<{ key?:string; value?: T; error?: string; loading: boolean; stale: boolean }>(() => ({ key, loading: Boolean(input), stale: Boolean(input) }));
  useEffect(() => {
    if (!client || !input) {
      setState(previous => previous.key === key && previous.value === undefined && previous.error === undefined && !previous.loading && !previous.stale ? previous : { key, loading: false, stale: false });
      return;
    }
    const resource = client.get<T>(name, input);
    return resource.subscribe(() => {
      const current = resource.get();
      const error = current.error ? errorMessage(current.error) : undefined;
      setState(previous => previous.key === key && Object.is(previous.value, current.value) && previous.error === error && previous.loading === current.loading && previous.stale === current.stale
        ? previous
        : { key, value: current.value, error, loading: current.loading, stale: current.stale });
    });
  }, [client, name, key]);
  return state.key===key?state:{loading:Boolean(input),stale:Boolean(input)};
}

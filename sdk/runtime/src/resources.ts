import type { NativeExecutionContext as importNativeExecutionContext } from './native-data';
import type { JsonValue, Unsubscribe } from './types';
import { notifyListeners } from './notify-listeners';
import { CommandOutcomeError } from './command-outcome-error';
export interface ResourceRequest { name: string; input: JsonValue; /** Backend provider reads only: name in this note's config.connections. Views read the note's queries. */ connection?: string; /** Managed display admission marker; background and command resources do not require it. */ displayContract?: 1; /** Stable managed hook lifetime; independent of display subscriptions. */ retentionId?: string }
export function resourceKey(name: string, input: JsonValue): string {
  return JSON.stringify([name, input], (_key, value) => value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : value);
}
export interface ResourceSnapshot<T = JsonValue> { key: string; epoch: string; version: number; data?: T; stale: boolean; error?: string; errorCode?: string }
export interface ResourcesClient {
  /** Optional managed snapshot ownership for display clients. */
  retain?(resource: ResourceRequest): Promise<Unsubscribe>;
  read<T = JsonValue>(resource: ResourceRequest): Promise<ResourceSnapshot<T>>;
  revalidate<T = JsonValue>(resource: ResourceRequest): Promise<ResourceSnapshot<T>>;
  subscribe<T = JsonValue>(resource: ResourceRequest, listener: (snapshot: ResourceSnapshot<T>) => void): Promise<Unsubscribe>;
}

/** Background ownership is tied to the note worker lifecycle, never an iframe. */
export interface BackendResources extends Pick<ResourcesClient,'read'|'revalidate'> {
  hold(resource:ResourceRequest):Promise<Unsubscribe>;
}

/** A query cannot reach commands, storage writes, agents or subprocesses. */
export interface QueryContext extends importNativeExecutionContext {
  /** Aborted when this read no longer has a consumer; never cancels a write action. */
  readonly signal?: AbortSignal;
  /** Reads an explicitly registered local query projection, or an already published snapshot.
   * Never starts ordinary provider load/refresh. Local database reads are allowed. */
  readonly resources: Pick<ResourcesClient, 'read'>;
  readonly note: Readonly<import('./types').NoteRuntimeIdentity>;
  readonly store: Pick<import('./types').StoreHost, 'read' | 'readMany'>;
  readonly db: Pick<import('./types').DbHost, 'read' | 'list' | 'stats'>;
  readonly notes: Pick<import('./types').NotesHost, 'lookup' | 'read' | 'query'>;
  readonly files: import('./note-files').NoteFilesReader;
  readonly previews: Pick<import('./types').PreviewHost, 'get' | 'list'>;
}
export type QueryDefinition = (input: JsonValue, context: QueryContext) => JsonValue | Promise<JsonValue>;


export interface CommandRef { executionId: string; status: string }
/** Transport options, separate from the action's business input. */
export interface ActionOptions {
  /** Reuse for retries of one intent; different intents must use different IDs. */
  requestId?: string;
  /** Stops waiting locally; accepted host work is not cancelled or retried. */
  signal?: AbortSignal;
}
export interface CommandsClient {
  invoke(name: string, input?: JsonValue, options?: ActionOptions): Promise<CommandRef>;
  cancel(executionId: string): Promise<{ accepted: boolean }>;
}

/** Wait through the shared stream. Aborting the wait never cancels the command. */
export function waitForCommand<T>(resources: ResourcesClient, command: CommandRef, options?: Pick<ActionOptions, 'signal'>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const signal = options?.signal;
    let stop: Unsubscribe | undefined, finished = false;
    const release = () => {
      const unsubscribe = stop;
      stop = undefined;
      if (unsubscribe) notifyListeners([unsubscribe]);
    };
    const finish = (error?: Error, value?: T) => {
      if (finished) return;
      finished = true;
      signal?.removeEventListener('abort', onAbort);
      release();
      if (error) reject(error); else resolve(value as T);
    };
    const onAbort = () => {
      const error = signal?.reason instanceof Error ? signal.reason : Object.assign(new Error(signal?.reason === undefined ? 'Command wait aborted' : String(signal.reason)), { name: 'AbortError' });
      finish(error);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) { onAbort(); return; }
    try {
      void resources.subscribe<{ status: string; result?: T; error?: string; detailExpired?: boolean }>(
        { name: 'command', input: { executionId: command.executionId } }, snapshot => {
          if (snapshot.error) { finish(new Error(snapshot.error)); return; }
          const state = snapshot.data;
          if (state?.status === 'completed') finish(state.detailExpired ? new CommandOutcomeError('Command completed, but its result is unavailable; do not resubmit automatically', command.executionId, state.status, true) : undefined, state.result);
          else if (state && (state.status === 'failed' || state.status === 'ambiguous' || state.status === 'cancelled')) finish(new CommandOutcomeError(state.error ?? state.status, command.executionId, state.status, state.detailExpired === true));
        },
      ).then(unsubscribe => {
        stop = unsubscribe;
        if (finished) release();
      }, error => finish(error instanceof Error ? error : new Error(String(error))));
    } catch (error) { finish(error instanceof Error ? error : new Error(String(error))); }
  });
}

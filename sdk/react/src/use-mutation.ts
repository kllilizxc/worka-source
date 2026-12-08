import { useCallback, useState } from 'react';
import type { ActionOptions } from '@dsh-workbench/runtime/view';
import { useMutationRunner, type ActionOutcome, type BoundActionOptions } from './mutation-runner';
import { useAsyncOperation } from './use-async-operation';
import { useDraftEditor } from './note-surface';
import type { NoteDraftOptions, NoteDraftCommand } from './note-draft-controller';
import { resourceSource, type ResourceOwner } from './resource-source';

/**
 * One status for one write, in the order a user experiences it:
 * - `idle`: nothing sent (or `reset()` was called).
 * - `pending`: sent, or a retry is checking what happened.
 * - `success`: Worka confirmed it ran and, when a `query` is given, that query
 *   has been read again since, so what the view shows already includes it.
 * - `error`: Worka confirmed it did not run. It is safe to send again.
 * - `unknown`: the outcome was lost (crash, disconnect, expired result). Do
 *   not send a new one: `retry()` checks the original request instead.
 */
export type MutationStatus = 'idle' | 'pending' | 'success' | 'error' | 'unknown';

export interface MutationOptions<Input, Result, Data> {
  /** Writes with different keys run independently; the same key never runs twice at once. Defaults to one key per action in this Runtime. */
  key?(input: Input): string;
  /** The query that shows this write. Success waits until it has been read after the write. */
  query?: ResourceOwner<Data>;
  /** Optional domain check: the returned receipt belongs to the intended target. */
  receiptConfirmed?(result: Result, input: Input): boolean;
  /** Optional: a fresh query shows the intended result, even if another write caused it. */
  confirm?(data: Data, input: Input, result: Result | undefined): boolean;
  /**
   * Pure optimistic projection applied while a write is in-flight or waiting for
   * `query` to advance past the write's receipt cursor. Automatically released
   * as soon as the fresh post-receipt query snapshot arrives.
   */
  optimistic?(data: Data, input: Input): Data;
}

export interface Mutation<Input, Result, Data = unknown> {
  /** Sends the write. Resolves to the result, or undefined when it did not succeed; never throws. */
  mutate(input: Input): Promise<Result | undefined>;
  status: MutationStatus;
  data: Result | undefined;
  error: Error | undefined;
  /** Same request again: a lost outcome is looked up, never re-sent as new work. */
  retry(): Promise<Result | undefined>;
  /** Back to idle. An `unknown` write is only hidden; it still blocks a duplicate. */
  reset(key?: string): void;
  readonly outcomes: readonly ActionOutcome<Input, Result>[];
  /** The status of one key, for lists where several rows write independently. */
  statusFor(key: string): MutationStatus;
  /** Applies `optimistic` for all active outcomes whose post-receipt view has not yet arrived. */
  project(data: Data | undefined): Data | undefined;
}

export function mutationStatus(outcome: ActionOutcome<unknown, unknown> | undefined): MutationStatus {
  if (!outcome) return 'idle';
  if (outcome.pending) return 'pending';
  if (outcome.needsVerification) return outcome.error || outcome.readError ? 'unknown' : 'pending';
  if (outcome.dismissed) return 'idle';
  return outcome.receiptConfirmed || outcome.stateConfirmed ? 'success' : 'error';
}

const SINGLE = 'mutation';
const single = () => SINGLE;
const never = () => false;

/**
 * `const save = useMutation(actions.saveCard, { query: cards })`, then
 * `save.mutate(input)` and render from `save.status`. Request identity,
 * duplicate suppression and receipt checks are handled by Worka. `outcomes`
 * preserves separate execution and observed-state facts for detailed notices.
 */
function useCommandMutation<Input, Result, Data = unknown>(
  action: (input: Input, options?: ActionOptions) => Promise<Result>,
  options: MutationOptions<Input, Result, Data> = {},
): Mutation<Input, Result, Data> {
  const keyOf = options.key ?? single;
  // Without `confirm`, success means "receipt confirmed and the query re-read after it".
  const runner = useMutationRunner<Input, Result, Data>((options.query
    ? { action, key: keyOf, query: options.query, confirm: options.confirm ?? never, receiptConfirmed: options.receiptConfirmed }
    : { action, key: keyOf, receiptConfirmed: options.receiptConfirmed }) as BoundActionOptions<Input, Result, Data>);
  const [last, setLast] = useState<{ key: string; input: Input }>();
  const outcome = last ? runner.for(last.key) : undefined;
  const send = useCallback((input: Input) => {
    const key = keyOf(input);
    setLast({ key, input });
    const previous = runner.for(key);
    // A settled write is history: the next mutate is a new request. An unsettled
    // one keeps its request, so `run` re-checks it rather than sending again.
    if (previous && !previous.pending && !previous.needsVerification) runner.dismiss(key);
    return runner.run(input);
  }, [runner, keyOf]);
  const retry = useCallback(async () => {
    if (!last) return undefined;
    const previous = runner.for(last.key);
    if (previous && !previous.needsVerification && (previous.receiptConfirmed || previous.stateConfirmed)) return previous.result;
    if (previous?.needsVerification && options.query) { await options.query[resourceSource].revalidate(); return runner.for(last.key)?.result; }
    return send(last.input);
  }, [last, runner, send, options.query]);
  const reset = useCallback((key?: string) => { const target = key ?? last?.key; if (target) runner.dismiss(target); if (!key || key === last?.key) setLast(undefined); }, [last, runner]);
  const optimisticFn = options.optimistic;
  const project = useCallback((data: Data | undefined): Data | undefined => {
    if (data === undefined || !optimisticFn) return data;
    return runner.outcomes.reduce<Data>(
      (acc, item) => (!item.dismissed && (item.pending || (item.receiptConfirmed && !item.viewCurrent)) ? optimisticFn(acc, item.input) : acc),
      data,
    );
  }, [optimisticFn, runner.outcomes]);
  const status = mutationStatus(outcome);
  return {
    mutate: send,
    outcomes: runner.outcomes,
    status,
    data: status === 'idle' ? undefined : outcome?.result,
    error: status === 'error' || status === 'unknown' ? outcome?.readError ?? outcome?.error : undefined,
    retry,
    reset,
    statusFor: key => mutationStatus(runner.for(key)),
    project,
  };
}


/** Local editable values use the existing bounded draft recovery and revision guards. */
type LocalDraftOptions<T> = T extends unknown ? Omit<T, 'command' | 'save'> : never;
export type MutationDraftOptions<Value, Input, Result> = {
  draft: LocalDraftOptions<NoteDraftOptions<Value, Input, Result>>;
  input: NoteDraftCommand<Value, Input, Result>['input'];
  receipt?: NoteDraftCommand<Value, Input, Result>['receipt'];
};
export type MutationLocalDraftOptions<Value> = {
  draft: LocalDraftOptions<NoteDraftOptions<Value, never, void>>;
  save: NonNullable<Extract<NoteDraftOptions<Value, never, void>, { save?: unknown }>['save']>;
};
/** Local UI/read work only; no receipt, persistence, or automatic retry. */
export function useMutation(): ReturnType<typeof useAsyncOperation>;
export function useMutation<Value>(options: MutationLocalDraftOptions<Value>): DraftMutation<Value, void>;
export function useMutation<Value, Input, Result>(action: (input: Input, options?: ActionOptions) => Promise<Result>, options: MutationDraftOptions<Value, Input, Result>): DraftMutation<Value, Result>;
export function useMutation<Input, Result, Data = unknown>(action: (input: Input, options?: ActionOptions) => Promise<Result>, options?: MutationOptions<Input, Result, Data>): Mutation<Input, Result, Data>;
export function useMutation(actionOrOptions?: ((input: any, options?: ActionOptions) => Promise<any>) | MutationLocalDraftOptions<any>, options: MutationOptions<any, any, any> | MutationDraftOptions<any, any, any> = {}): any {
  if (!actionOrOptions) return useAsyncOperation();
  if (typeof actionOrOptions !== 'function') {
    return useDraftMutation({ ...actionOrOptions.draft, save: actionOrOptions.save } as NoteDraftOptions<any>);
  }
  // The mode is part of a hook's identity, just like its action. Never switch it in place.
  if ('draft' in options) return useDraftMutation({ ...options.draft, command: { action: actionOrOptions, input: options.input, receipt: options.receipt } } as NoteDraftOptions<any>);
  return useCommandMutation(actionOrOptions, options);
}
export function useDraftMutation<Value, Input = any, Result = any>(options: NoteDraftOptions<Value, Input, Result>) {
  const { save, result, getResult, receiptConfirmed, ...draft } = useDraftEditor(options);
  const status: MutationStatus = draft.saving ? 'pending' : draft.conflicted ? 'unknown' : draft.error ? 'error' : receiptConfirmed ? 'success' : 'idle';
  return { draft, mutate: save, retry: save, reset: draft.reset, status, data: result, getData: getResult, error: draft.error };
}
export type DraftMutation<Value, Result = unknown> = ReturnType<typeof useDraftMutation<Value, any, Result>>;

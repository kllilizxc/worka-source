import { useCallback, useEffect, useInsertionEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { isCommandOutcomeError, notifyListeners, type ActionOptions, type ResourceSnapshot, type Runtime } from '@dsh-workbench/runtime/view';
import { noteActionBinding, actionNotExecuted, actionError as asError, type NoteActionBinding } from './action-binding';
import { CommandIntent } from './command-intent';
import { useAsyncOperation } from './use-async-operation';
import { resourceSource, type ResourceOwner, type ResourceRecovery, type ResourceSource } from './resource-source';

export interface ActionRunner {
  /** Failures resolve to undefined; an AbortError remains a local cancellation. */
  run<T>(fn: () => Promise<T>): Promise<T | undefined>;
  pending: boolean;
  error: Error | undefined;
  clearError(): void;
}

/** Execution receipts and observed business state are deliberately separate facts. */
export interface ActionOutcome<Input, Result> {
  readonly key: string;
  readonly input: Input;
  readonly requestId: string;
  readonly result: Result | undefined;
  readonly error: Error | undefined;
  readonly readError: Error | undefined;
  readonly pending: boolean;
  readonly receiptConfirmed: boolean;
  /** The desired state was observed; this does not prove this invocation caused it. */
  readonly stateConfirmed: boolean;
  /** A fresh post-receipt read/stream established the current view, even if it changed again. */
  readonly viewCurrent: boolean;
  /** Current fresh query matches the target; later changes never erase execution facts or re-lock it. */
  readonly currentMatches: boolean;
  readonly needsVerification: boolean;
  readonly dismissed: boolean;
}

/** A command receipt without an invented business-state query. */
export interface ReceiptActionOptions<Input, Result> {
  action: (input: Input, options?: ActionOptions) => Promise<Result>;
  key(input: Input): string;
  query?: never;
  confirm?: never;
  receiptConfirmed?(result: Result, input: Input): boolean;
}
export interface BoundActionOptions<Input, Result, Data> {
  action: (input: Input, options?: ActionOptions) => Promise<Result>;
  query: ResourceOwner<Data>;
  key(input: Input): string;
  /** Validates the receipt's domain identity; an unusable receipt is never success. */
  receiptConfirmed?(result: Result, input: Input): boolean;
  confirm(data: Data, input: Input, result: Result | undefined): boolean;
}
export interface BoundActionRunner<Input, Result> {
  /** Receipt-only: reuse a result, or explicitly re-read an unknown receipt;
   * never invoke the action again until a settled intent is dismissed. */
  run(input: Input): Promise<Result | undefined>;
  /** Latest fact for each independent business key, kept when its row disappears. */
  outcomes: readonly ActionOutcome<Input, Result>[];
  latest: ActionOutcome<Input, Result> | undefined;
  for(key: string): ActionOutcome<Input, Result> | undefined;
  pending: boolean;
  error: Error | undefined;
  clearError(): void;
  /** Release a finished receipt-only intent before explicitly starting another.
   * Unknown or in-flight work is only hidden, never unlocked or replayed. */
  dismiss(key: string): void;
}

type AnyOptions = BoundActionOptions<any, any, any> | ReceiptActionOptions<any, any>;
type AnyOutcome = ActionOutcome<any, any>;
type RunRecord = {
  outcome: AnyOutcome;
  intent: CommandIntent<any>;
  owner: symbol;
  notExecuted: boolean;
  confirm?: BoundActionOptions<any, any, any>['confirm'];
  receiptOnly: boolean;
  receiptCheck?: (result: any, input: any) => boolean;
  source?: ResourceSource<any>;
  recovery?: ResourceRecovery<any>;
  identity?: string;
  clientIdentity?: object;
  receiptCursor?: { epoch: string; version: number };
  floor?: { epoch: string; version: number };
  retiredEpochs: Set<string>;
  promise?: Promise<any>;
};
// Only these host receipts prove business work did not start. Local cancellation
// and ordinary/ambiguous failures never establish that fact.
const notExecuted = actionNotExecuted;
const fresh = (snapshot: ResourceSnapshot<unknown> | undefined) => snapshot && !snapshot.error && !snapshot.stale && snapshot.data !== undefined;
const owns = (record: RunRecord, source: ResourceSource<any>) => record.identity === source.identity && record.clientIdentity === source.clientIdentity;

/** A tiny result owner for an existing note action. There is no queue, timer or replay. */
class BoundRuns {
  constructor(private runtime: Runtime) {}
  private records = new Map<string, RunRecord>();
  private listeners = new Set<() => void>();
  private owners = new Map<ResourceSource<any>, { tokens: Set<symbol>; stop?: () => void; recovery?: boolean }>();
  private snapshot: readonly AnyOutcome[] = [];
  private liveOwners = new Set<symbol>();
  retain(token: symbol) { this.liveOwners.add(token); }
  release(token: symbol) {
    this.liveOwners.delete(token);
    for(const [source,owner] of this.owners){
      owner.tokens.delete(token);
      if(!this.liveOwners.size || !owner.recovery&&!owner.tokens.size){
        const stop=owner.stop;owner.stop=undefined;stop?.();
        if(owner.recovery){this.owners.delete(source);source.dispose();}
        else if(!owner.tokens.size)this.owners.delete(source);
      }
    }
    // Query-verified facts finish with their display owner. Receipt-only results
    // still belong to an explicit intent until dismiss; remount never replays it.
    for(const [key,record] of this.records){
      if(record.owner!==token)continue;
      record.source=undefined;
      if(!record.receiptOnly&&!record.outcome.pending&&!record.outcome.needsVerification)this.records.delete(key);
    }
    this.snapshot=[...this.records.values()].map(record=>record.outcome);
    // Notify surviving owners after insertion cleanup, never during commit.
    if(this.liveOwners.size)void Promise.resolve().then(()=>{this.syncSources();notifyListeners(this.listeners);});
  }
  private claim(record: RunRecord) {
    if(this.liveOwners.has(record.owner))return;
    for(const [source,owner] of this.owners)if(!owner.recovery&&owns(record,source)){
      const token=[...owner.tokens].find(token=>this.liveOwners.has(token));
      if(token){record.owner=token;return;}
    }
  }
  get = () => this.snapshot;
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  for = (key: string) => this.records.get(key)?.outcome;
  private publish(record: RunRecord, patch: Partial<AnyOutcome>) {
    this.claim(record);
    record.outcome = { ...record.outcome, ...patch };
    if(!record.outcome.pending&&!record.outcome.needsVerification){
      record.source=undefined;
      record.recovery=undefined;
      if(!record.receiptOnly&&!this.liveOwners.has(record.owner)&&this.records.get(record.outcome.key)===record)this.records.delete(record.outcome.key);
    }
    this.snapshot = [...this.records.values()].map(value => value.outcome);
    notifyListeners(this.listeners);
    this.syncSources();
  }
  private syncSources() {
    if(!this.liveOwners.size)return;
    for(const record of this.records.values())this.claim(record);
    const displayed=[...this.owners.values()].some(owner=>!owner.recovery);
    // A page/filter change can retire the hook that launched an uncertain write.
    // Observe its original resource through the same client until it is checked;
    // never let a different query input verify the old business target.
    for(const [source,owner] of this.owners)if(owner.recovery){
      const needed=[...this.records.values()].some(record=>owns(record,source)&&record.outcome.needsVerification);
      const attached=[...this.owners].some(([other,value])=>!value.recovery&&other.identity===source.identity&&other.clientIdentity===source.clientIdentity);
      if(!displayed||!needed||attached){this.owners.delete(source);const stop=owner.stop;owner.stop=undefined;stop?.();source.dispose();}
    }
    if(!displayed)return;
    for(const record of this.records.values())if(record.outcome.needsVerification&&record.recovery&&![...this.owners.keys()].some(source=>owns(record,source))){
      const source=record.recovery.open();source.retain();this.owners.set(source,{tokens:new Set(),recovery:true});
    }
    for (const [source, owner] of this.owners) {
      const waiting = [...this.records.values()].some(record => owns(record,source) && (!record.outcome.dismissed || record.outcome.needsVerification));
      if (!waiting && owner.stop) { const stop=owner.stop;owner.stop=undefined;stop(); }
      if (!waiting || owner.stop) continue;
      const check = () => {
        for (const record of this.records.values()) if (owns(record,source) && !record.outcome.pending && (!record.outcome.dismissed || record.outcome.needsVerification)) {
          if(record.outcome.needsVerification)record.source = source;
          const state = source.get();
          if (!state.error) this.check(record,state.snapshot,false);
        }
      };
      // A transport can synchronously publish during subscribe.
      owner.stop = () => {};
      const stop = source.subscribe(check);
      if (owner.stop) owner.stop=stop; else stop();
      check();
    }
  }
  attach(token: symbol, source: ResourceSource<any>) {
    let owner = this.owners.get(source);
    if (owner) owner.tokens.add(token);
    else { owner={tokens:new Set([token])};this.owners.set(source,owner); }
    this.syncSources();
    return () => {
      owner!.tokens.delete(token);
      if(!owner!.tokens.size){
        if(this.owners.get(source)===owner)this.owners.delete(source);
        const stop=owner!.stop;owner!.stop=undefined;stop?.();this.syncSources();
      }
    };
  }
  private check(record: RunRecord, snapshot: ResourceSnapshot<any> | undefined, causal: boolean): boolean {
    if (!record.confirm || !fresh(snapshot) || record.retiredEpochs.has(snapshot!.epoch)) return false;
    if(record.floor?.epoch===snapshot!.epoch && snapshot!.version<record.floor.version)return false;
    if(record.floor && record.floor.epoch!==snapshot!.epoch)record.retiredEpochs.add(record.floor.epoch);
    record.floor={epoch:snapshot!.epoch,version:snapshot!.version};
    let matches: boolean;
    try { matches = record.confirm(snapshot!.data, record.outcome.input, record.outcome.result); }
    catch (cause) { this.publish(record, {readError:asError(cause)}); return false; }
    const cursor = record.receiptCursor;
    const afterReceipt = causal || Boolean(cursor && (snapshot!.epoch !== cursor.epoch || snapshot!.version > cursor.version));
    const stateConfirmed = record.outcome.stateConfirmed || matches;
    const viewCurrent = record.outcome.viewCurrent || afterReceipt || matches;
    const needsVerification = !(record.notExecuted || stateConfirmed || record.outcome.receiptConfirmed && viewCurrent);
    if (record.outcome.stateConfirmed !== stateConfirmed || record.outcome.viewCurrent !== viewCurrent
      || record.outcome.currentMatches !== matches || record.outcome.needsVerification !== needsVerification) {
      this.publish(record, {stateConfirmed,viewCurrent,currentMatches:matches,needsVerification});
    }
    return !needsVerification;
  }
  /** An explicit retry inspects the existing receipt. It never invokes business work. */
  private verifyReceipt(record: RunRecord): Promise<any> {
    record.promise = Promise.resolve().then(async () => {
      try {
        const result = await record.intent.verify();
        record.notExecuted = false;
        const receiptConfirmed = record.receiptCheck ? record.receiptCheck(result,record.outcome.input) : true;
        this.publish(record,{result,receiptConfirmed,needsVerification:!receiptConfirmed,error:undefined,readError:receiptConfirmed?undefined:new Error('The command receipt does not confirm this target')});
      } catch (cause) {
        record.notExecuted = notExecuted(cause);
        this.publish(record,{readError:asError(cause),...(isCommandOutcomeError(cause)?{error:asError(cause)}:{}),needsVerification:!record.notExecuted});
      }
      this.publish(record,{pending:false});
      return record.outcome.result;
    });
    this.publish(record,{pending:true,readError:undefined,dismissed:false});
    return record.promise;
  }
  run = (owner: symbol, options: AnyOptions, input: any): Promise<any> => {
    const key = options.key(input);
    const previous = this.records.get(key);
    if (previous) {
      if (previous.outcome.pending) return previous.promise!;
      if (previous.receiptOnly && !options.query) return previous.outcome.needsVerification ? this.verifyReceipt(previous) : Promise.resolve(previous.outcome.result);
      if (previous.outcome.needsVerification) return previous.promise ?? Promise.resolve(previous.outcome.result);
    }
    const source = options.query?.[resourceSource];
    const baseline=source?.get().snapshot;
    const requestId = `action-${crypto.randomUUID()}`;
    const record: RunRecord = {intent:new CommandIntent(requestId,{runtime:this.runtime,name:""}),owner,notExecuted:false,receiptOnly:!source,receiptCheck:options.receiptConfirmed,source,recovery:source?.recovery(),identity:source?.identity,clientIdentity:source?.clientIdentity,confirm:options.confirm,retiredEpochs:new Set(),floor:baseline?{epoch:baseline.epoch,version:baseline.version}:undefined,outcome:{key,input,requestId,result:undefined,error:undefined,readError:undefined,
      pending:true,receiptConfirmed:false,stateConfirmed:false,viewCurrent:false,currentMatches:false,needsVerification:true,dismissed:false}};
    // Register synchronously before invoking any caller code: repeated same-key
    // clicks share the existing intent, while other keys remain independent.
    this.records.delete(key); this.records.set(key,record);
    record.promise = Promise.resolve().then(async () => {
      try {
        const result = await record.intent.run(options.action,input);
        let receiptConfirmed = false;
        try { receiptConfirmed = options.receiptConfirmed ? options.receiptConfirmed(result,input) : true; }
        catch (cause) { this.publish(record,{error:asError(cause)}); }
        this.publish(record,{result,receiptConfirmed,...(record.receiptOnly ? {needsVerification:!receiptConfirmed,...(!receiptConfirmed?{readError:new Error('The command receipt does not confirm this target')}:{})} : {})});
      } catch (cause) {
        // Only a typed host failed/cancelled receipt proves rejection before
        // effects. Ordinary errors and ambiguous/expired results stay unresolved.
        record.notExecuted=notExecuted(cause);
        this.publish(record,{error:asError(cause),...(record.notExecuted?{needsVerification:false}:{})});
      }
      if (!source) {
        this.publish(record,{pending:false});
        return record.outcome.result;
      }
      const before = source.get().snapshot;
      record.receiptCursor = before ? {epoch:before.epoch,version:before.version} : undefined;
      try {
        // Uses the query's existing retained owner, including while Activity hides
        // display effects. Cancellation never means a host write was undone.
        const snapshot = await source.revalidateForDraft();
        if (!fresh(snapshot)) throw new Error(snapshot.error || 'The query did not return fresh data');
        this.check(record,snapshot,true);
      } catch (cause) { this.publish(record,{readError:asError(cause)}); }
      this.publish(record,{pending:false});
      const observed=[...this.owners.keys()].find(value=>owns(record,value))??record.source??source;
      const current=observed.get();
      if(!current.error)this.check(record,current.snapshot,false);
      return record.outcome.result;
    });
    this.publish(record,{});
    return record.promise;
  };
  dismiss = (key: string) => {
    const record=this.records.get(key);
    if (!record) return;
    if (record.receiptOnly && !record.outcome.pending && !record.outcome.needsVerification) this.records.delete(key);
    this.publish(record,{dismissed:true});
  };
  clearError = () => { for (const record of this.records.values()) if (!record.outcome.dismissed) this.publish(record,{dismissed:true}); };
}

// Runtime identity is the existing note/iframe owner. Unresolved request IDs and
// undismissed receipt-only results survive real unmount/remount. Runtime end clears this
// in-memory ownership. Nothing automatically invokes a command on reattachment.
const boundRuns = new WeakMap<Runtime, Map<string, BoundRuns>>();
function runsFor(binding: NoteActionBinding): BoundRuns {
  let actions = boundRuns.get(binding.runtime);
  if (!actions) boundRuns.set(binding.runtime,actions=new Map());
  let runs = actions.get(binding.name);
  if (!runs) actions.set(binding.name,runs=new BoundRuns(binding.runtime));
  return runs;
}
const EMPTY: readonly AnyOutcome[] = [];
const emptySubscribe = () => () => {};
const emptyGet = () => EMPTY;

export function useMutationRunner(): ActionRunner;
export function useMutationRunner<Input, Result>(options: ReceiptActionOptions<Input, Result>): BoundActionRunner<Input, Result>;
export function useMutationRunner<Input, Result, Data>(options: BoundActionOptions<Input, Result, Data>): BoundActionRunner<Input, Result>;
/** Optional binding adds per-target receipt verification to the existing action runner. */
export function useMutationRunner(options?: AnyOptions): ActionRunner | BoundActionRunner<any, any> {
  const owner = useRef(Symbol('action owner')).current;
  const local = useAsyncOperation();
  const latestOptions = useRef(options);
  latestOptions.current = options;
  const binding = options && (options.action as typeof options.action & {[noteActionBinding]?:NoteActionBinding})[noteActionBinding];
  if (options && !binding) throw new Error('Bound useMutationRunner requires a typed useNote action');
  const runs = useMemo(() => binding ? runsFor(binding) : undefined,[binding?.runtime,binding?.name]);
  const source = options?.query?.[resourceSource];
  useInsertionEffect(()=>{runs?.retain(owner);return()=>runs?.release(owner);},[runs,owner,local.run]);
  useEffect(() => runs && source ? runs.attach(owner,source) : undefined,[runs,source,owner]);
  const outcomes = useSyncExternalStore(runs?.subscribe ?? emptySubscribe,runs?.get ?? emptyGet,runs?.get ?? emptyGet);
  const run = useCallback(async (input: any) => {
    if (runs) return runs.run(owner,latestOptions.current!,input);
    return local.run(input);
  },[runs,owner,local.run]);
  const clearError = useCallback(() => { if(runs) runs.clearError(); else local.clearError(); },[runs,local.clearError]);
  if (!runs) return local;
  const latest = outcomes.at(-1);
  return {run,outcomes,latest,for:runs.for,pending:outcomes.some(outcome=>outcome.pending),error:latest?.dismissed?undefined:latest?.readError??latest?.error,clearError,dismiss:runs.dismiss};
}

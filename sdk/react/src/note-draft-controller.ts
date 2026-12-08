import { notifyListeners, type ActionOptions } from '@dsh-workbench/runtime/view';
import { noteActionBinding, actionNotExecuted, type NoteActionBinding } from './action-binding';
import { CommandIntent } from './command-intent';
/** Draft state is local. Revisions belong to the caller's business resource. */
export type DraftRevision = string | number | null;
export type DraftSourceCursor = { epoch: string; version: number };
export type NoteDraftSourceSnapshot<Value> = { value: Value; revision?: DraftRevision; cursor?: DraftSourceCursor };
export type NoteDraftSource<Value> = NoteDraftSourceSnapshot<Value> & {
  ready: boolean;
  error?: Error;
  /** A causal read started after the save receipt, including its resource cursor. */
  refresh(): Promise<NoteDraftSourceSnapshot<Value>>;
};
export type NoteDraftContext<Value> = {
  key: string;
  baseline: Value;
  revision: DraftRevision | undefined;
  /** Pass this context as the typed action's second argument to bind retries. */
  requestId: string;
  /** Cancellation fences this client, not an already accepted server write. */
  signal: AbortSignal;
};
export type NoteDraftReceipt<Value> = { value?: Value; revision?: DraftRevision };
type DraftBehavior<Value> = {
  /** Include the business target and its generation; reuse only for the same target. */
  key: string;
  /** Values must be immutable. Default equality supports JSON-shaped values. */
  isEqual?: (first: Value, second: Value) => boolean;

};
/** One complete typed action, with pure business input and receipt projections. */
export type NoteDraftCommand<Value, Input, Result> = {
  action: (input: Input, options?: ActionOptions) => Promise<Result>;
  input(value: Value, context: NoteDraftContext<Value>): Input;
  receipt?(result: Result, value: Value, context: NoteDraftContext<Value>): NoteDraftReceipt<Value>;
};
export type NoteDraftOptions<Value, Input = any, Result = any> = DraftBehavior<Value> & (
  | { command: NoteDraftCommand<Value, Input, Result>; save?: never }
  | { save: (value: Value, context: NoteDraftContext<Value>) => Promise<void | NoteDraftReceipt<Value>> | void | NoteDraftReceipt<Value>; command?: never }
) & (
  | { source: NoteDraftSource<Value>; value?: never; revision?: never }
  | { source?: never; value: Value; revision?: DraftRevision }
);
/** Bounded host recovery stores framework drafts, never arbitrary React state. */
export type NoteDraftCheckpoint<Value> = {
  version: 1; key: string; value: Value; baseline: Value; revision?: DraftRevision;
  intent?: { value: Value; baseline: Value; revision?: DraftRevision; requestId: string };
  uncertain: boolean;
  /** Only execution identity survived; omitted values must never be submitted or projected. */
  identityOnly?: true;
  command?: { name: string; input: unknown };
  receipt?: { result?: unknown };
};
export type DraftSnapshot<Value> = { value: Value; dirty: boolean; saving: boolean; conflicted: boolean; error: Error | undefined; recoveryWarning?: Error; result?: unknown; receiptConfirmed?: boolean };
const equal = <Value>(a: Value, b: Value) => Object.is(a, b) || JSON.stringify(a) === JSON.stringify(b);
const conflictError = () => new Error('保存已确认，但来源与回执的先后顺序尚未核实；请重试核对来源，不会重复提交保存。');
const input = <Value>(options: NoteDraftOptions<Value>): NoteDraftSourceSnapshot<Value> => options.source ?? options;

/** Shared state machine. Opaque revisions identify values; only resource cursors order them. */
export class NoteDraftController<Value> {
  private options: NoteDraftOptions<Value>;
  /** The recovery owner persists the exact intent before business submission. */
  beforeSubmit?: () => Promise<void>;
  private saveConfirmed = false;
  private identityOnly = false;
  private contentWarning?: Error;
  private baseline: Value;
  private revision: DraftRevision | undefined;
  private source: Value;
  private sourceRevision: DraftRevision | undefined;
  private sourceCursor?: DraftSourceCursor;
  private sourceSequence = 0;
  private observedRevisions = new Map<DraftRevision, number>();
  private retiredEpochs = new Set<string>();
  private inputValue: Value;
  private inputRevision: DraftRevision | undefined;
  private inputCursor?: DraftSourceCursor;
  private superseded = new Set<DraftRevision>();
  private waitingForRevision = false;
  private versioned: boolean;
  private generation = 0;
  private intent?: { value: Value; baseline: Value; revision: DraftRevision | undefined; requestId: string };
  private pending?: { abort: AbortController; promise: Promise<boolean> };
  private reconciliation?: { revision: DraftRevision | undefined };
  private sourceFence?: { revision: DraftRevision | undefined };
  private listeners = new Set<() => void>();
  private snapshot: DraftSnapshot<Value>;
  private recoveryPending?: Promise<void>;
  private recoveryUncertain = false;
  private commandIntent?: { name: string; input: unknown };
  private mutationIntent?: CommandIntent<any>;
  private commandReceipt?: { result?: unknown };
  private retainReceipt = false;
  private localEdits = 0;
  private recoveryFailure?: Error;
  private recoveryWarning?: Error;
  private attached = true;
  private displayed = true;
  private attachmentGeneration = 0;
  private invocationStarted = false;
  constructor(options: NoteDraftOptions<Value>) {
    this.options = options;
    const next = input(options);
    this.versioned = next.revision !== undefined;
    this.baseline = this.source = this.inputValue = next.value;
    this.revision = this.sourceRevision = this.inputRevision = next.revision;
    this.sourceCursor = this.inputCursor = next.cursor;
    if (next.revision !== undefined) this.observedRevisions.set(next.revision, 0);
    this.snapshot = { value: next.value, dirty: false, saving: false, conflicted: false, error: options.source?.error };
  }
  /** Live ownership, unlike bounded serialization, also retains non-JSON values. */
  hasResponsibility() { return this.snapshot.dirty || this.snapshot.saving || this.recoveryUncertain || !!this.reconciliation || (!!this.commandReceipt && this.retainReceipt) || this.recoveryBlocked(); }
  whenRecovered() { return this.recoveryPending; }
  hasPending() { return !!this.pending; }
  cancelUnstarted() {
    if (this.pending && this.intent && !this.invocationStarted) {
      this.generation++; this.pending.abort.abort(); this.pending = undefined;
      this.snapshot = { ...this.snapshot, saving: false };
    }
  }
  private retireReadOwner() {
    this.attachmentGeneration++;
    if (this.reconciliation || this.recoveryUncertain) {
      this.pending?.abort.abort(); this.pending = undefined;
      this.snapshot = { ...this.snapshot, saving: false, dirty: true, conflicted: true };
    }
  }
  /** True deletion retires executable hook closures, but not accepted work. */
  detach(retireInvocation = true) {
    this.attached = false;
    if (retireInvocation) this.cancelUnstarted();
    this.retireReadOwner();
    const { key, isEqual } = this.options;
    this.options = { key, isEqual, value: this.source, revision: this.sourceRevision,
      save: () => { throw new Error('Reattach this editor before saving.'); } };
  }
  /** Switch only the live read owner; an accepted invocation is unchanged. */
  rebind(options: NoteDraftOptions<Value>, displayed: boolean) {
    this.retireReadOwner(); this.attached = false;
    this.attach(options, displayed);
  }
  pauseDisplay() { this.displayed = false; }
  attach(options: NoteDraftOptions<Value>, displayed = true) {
    const resumed = !this.attached || (!this.displayed && displayed);
    this.attached = true; this.displayed = displayed;
    this.receive(options);
    // This branch can only verify an accepted receipt. It never submits a write.
    if (resumed && this.reconciliation && !this.pending) void this.save();

  }
  recoveryNeedsRetry() { return !!this.recoveryFailure && !this.recoveryPending; }
  recoveryBlocked() { return Boolean(this.recoveryPending || this.recoveryFailure); }
  checkpoint(): NoteDraftCheckpoint<Value> | null {
    if (!this.snapshot.dirty && !this.snapshot.saving && !this.recoveryUncertain && !this.reconciliation && (!this.commandReceipt || !this.retainReceipt)) return null;
    return { version: 1, key: this.options.key, value: this.identityOnly ? null as Value : this.snapshot.value, baseline: this.identityOnly ? null as Value : this.baseline,
      ...(this.revision === undefined ? {} : { revision: this.revision }),
      ...(this.intent ? { intent: { ...this.intent } } : {}),
      ...(this.identityOnly ? { identityOnly: true as const } : {}),
      uncertain: this.snapshot.saving || this.recoveryUncertain || !!this.reconciliation,
      ...(this.commandIntent ? { command: this.commandIntent } : {}),
      ...(this.commandReceipt ? { receipt: this.commandReceipt } : {}) };
  }
  prepareRecovery(recover: () => Promise<void>) {
    this.recoveryFailure = undefined;
    const promise = Promise.resolve().then(recover).catch(cause => {
      this.recoveryFailure = cause instanceof Error ? cause : new Error(String(cause));
      this.reportRecoveryError(this.recoveryFailure);
    }).finally(() => { if (this.recoveryPending === promise) this.recoveryPending = undefined; });
    this.recoveryPending = promise;
    return promise;
  }
  reportRecoveryError(error: Error) {
    if (this.snapshot.error?.message !== error.message) this.publish({ ...this.snapshot, error });
  }
  /** Checkpoint publication is best-effort and never replaces a business/save error. */
  reportRecoveryWarning(recoveryWarning: Error | undefined) {
    if (this.recoveryWarning?.message === recoveryWarning?.message) return;
    this.recoveryWarning = recoveryWarning;
    this.publish(this.snapshot);
  }
  restore(checkpoint: NoteDraftCheckpoint<Value>) {
    if (checkpoint.version !== 1 || checkpoint.key !== this.options.key) throw new Error('Draft recovery identity does not match this editor');
    if (this.localEdits || this.snapshot.dirty || this.snapshot.saving) throw new Error('A recovered draft is available, but this editor already changed. Reopen before editing to recover it safely.');
    if (checkpoint.command) {
      const action=this.options.command?.action;
      const binding=action && (action as typeof action & {[noteActionBinding]?:NoteActionBinding})[noteActionBinding];
      if (!binding || binding.name!==checkpoint.command.name) throw new Error('Recovered draft command does not match this editor');
    }
    this.identityOnly = checkpoint.identityOnly === true;
    if (this.identityOnly) {
      if (!checkpoint.intent || !checkpoint.command) throw new Error('An identity-only checkpoint needs its original command and request');
      this.contentWarning = new Error('The previous save can be checked, but its large local edits could not be restored. Read the saved result before editing again.');
    }
    this.baseline = this.identityOnly ? this.source : checkpoint.baseline; this.revision = checkpoint.revision;
    this.versioned ||= checkpoint.revision !== undefined;
    this.intent = checkpoint.intent ? { ...checkpoint.intent, revision: checkpoint.intent.revision } : undefined;
    this.recoveryUncertain = checkpoint.uncertain;
    this.commandIntent = checkpoint.command; this.commandReceipt = checkpoint.receipt; this.retainReceipt = !this.options.source;
    if (checkpoint.receipt && checkpoint.uncertain) { this.recoveryUncertain=false; this.reconciliation={revision:checkpoint.revision}; }
    this.publish({ value: this.identityOnly ? this.source : checkpoint.value, dirty: checkpoint.uncertain || !this.same(checkpoint.value,checkpoint.baseline), saving: false, conflicted: checkpoint.uncertain,
      error: this.contentWarning ?? (checkpoint.uncertain ? new Error('The previous save outcome is still unknown. Verify its command receipt before continuing; the save will not be replayed.') : undefined) });
  }
  get = () => this.snapshot;
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  private same(a: Value, b: Value) { return (this.options.isEqual ?? equal)(a, b); }
  private publish(next: DraftSnapshot<Value>) {
    // Checkpoint transport owns this status independently of business snapshots.
    // Reset, restore or a successful save is not an acknowledgement from it.
    this.snapshot = { ...next, recoveryWarning: this.recoveryWarning ?? this.contentWarning, result: this.commandReceipt?.result, receiptConfirmed: !!this.commandReceipt || this.saveConfirmed };
    notifyListeners(this.listeners);
  }
  private observe(next: NoteDraftSourceSnapshot<Value>): boolean {
    const cursor = next.cursor;
    if (cursor) {
      if (this.retiredEpochs.has(cursor.epoch)) return false;
      if (this.sourceCursor?.epoch === cursor.epoch && cursor.version < this.sourceCursor.version) return false;
      if (this.sourceCursor && this.sourceCursor.epoch !== cursor.epoch) {
        this.retiredEpochs.add(this.sourceCursor.epoch);
        this.superseded.clear(); this.observedRevisions.clear();
      }
    }
    if (next.revision !== undefined && this.superseded.has(next.revision)) return false;
    if (this.sourceRevision !== undefined && this.observedRevisions.has(this.sourceRevision) && !Object.is(this.sourceRevision, next.revision)) this.superseded.add(this.sourceRevision);
    this.source = next.value; this.sourceRevision = next.revision; this.sourceCursor = cursor;
    this.sourceSequence++;
    if (next.revision !== undefined) this.observedRevisions.set(next.revision, this.sourceSequence);
    return true;
  }
  /** True only if the ordered source actually contained this receipt, not from arrival time alone. */
  private sourceConfirms(revision: DraftRevision | undefined): boolean {
    return revision !== undefined && this.observedRevisions.has(revision);
  }
  /** A refreshed source never silently overwrites a dirty or in-flight draft. */
  receive(options: NoteDraftOptions<Value>, behavior = true) {
    if (behavior) this.options = options;
    if (options.source && (!options.source.ready || options.source.error)) {
      if (options.source.error && this.snapshot.error?.message !== options.source.error.message) this.publish({ ...this.snapshot, error: options.source.error });
      return;
    }
    const next = input(options);
    if (next.revision !== undefined) this.versioned = true;
    const changed = !this.same(next.value, this.inputValue) || !Object.is(next.revision, this.inputRevision)
      || next.cursor?.epoch !== this.inputCursor?.epoch || next.cursor?.version !== this.inputCursor?.version;
    if (!changed) return;
    if (this.waitingForRevision && Object.is(next.revision, this.revision)) return;
    if (!this.observe(next)) return;
    this.inputValue = next.value; this.inputRevision = next.revision; this.inputCursor = next.cursor;
    if (this.snapshot.saving) return;
    if (this.recoveryUncertain) return;
    if (this.sourceFence) {
      if (this.sourceConfirms(this.sourceFence.revision)) this.sourceFence = undefined;
      else {
        this.reconciliation = this.sourceFence; this.sourceFence = undefined;
        this.publish({ ...this.snapshot, dirty: true, conflicted: true, error: conflictError() });
        if (this.options.source) void this.save();
        return;
      }
    }
    if (this.reconciliation) {
      if (this.sourceConfirms(this.reconciliation.revision)) this.completeReconciliation();
      return;
    }
    if (this.snapshot.dirty || this.waitingForRevision) return;
    this.baseline = next.value; this.revision = next.revision;
    this.waitingForRevision = this.versioned && next.revision === undefined;
    this.publish({ ...this.snapshot, value: next.value, error: undefined });
  }
  set = (value: Value | ((previous: Value) => Value)) => {
    this.localEdits++;
    const next = typeof value === 'function' ? (value as (previous: Value) => Value)(this.snapshot.value) : value;
    this.publish({ ...this.snapshot, value: next, dirty: this.recoveryUncertain || !!this.reconciliation || !this.same(next, this.baseline), error: this.recoveryUncertain || this.reconciliation ? this.snapshot.error : undefined });
  };
  reset = () => {
    const unresolved = !!this.commandIntent && !this.commandReceipt && (this.recoveryUncertain || !!this.pending && this.invocationStarted);
    this.localEdits++; this.recoveryUncertain = unresolved; this.recoveryFailure = undefined;
    this.saveConfirmed = false; this.contentWarning = undefined;
    if (!unresolved) { this.identityOnly = false; this.commandIntent = undefined; this.commandReceipt = undefined; this.mutationIntent = undefined; }
    this.generation++;
    this.pending?.abort.abort(); this.pending = undefined; if (!unresolved) this.intent = undefined;
    if (this.reconciliation) {
      // Discard local edits, but don't pretend an incomparable snapshot is safe.
      this.publish({ value: this.baseline, dirty: true, saving: false, conflicted: true, error: conflictError() });
      return;
    }
    this.baseline = this.source; this.revision = this.sourceRevision;
    this.waitingForRevision = this.versioned && this.sourceRevision === undefined;
    this.publish({ value: this.source, dirty: unresolved, saving: false, conflicted: unresolved, error: undefined });
  };
  private completeReconciliation() {
    const localEdits = !this.same(this.snapshot.value, this.baseline);
    this.reconciliation = undefined; this.sourceFence = undefined;
    if (!localEdits) {
      this.baseline = this.source; this.revision = this.sourceRevision;
      this.waitingForRevision = this.versioned && this.sourceRevision === undefined;
    } else if (this.waitingForRevision && this.same(this.source, this.baseline) && this.sourceRevision !== undefined) {
      this.revision = this.sourceRevision; this.waitingForRevision = false;
    }
    this.publish({ value: localEdits ? this.snapshot.value : this.source, dirty: localEdits, saving: false, conflicted: false, error: undefined });
  }
  private async refreshSource(generation: number): Promise<boolean> {
    if (!this.attached) {
      this.publish({ ...this.snapshot, saving: false, dirty: true, conflicted: true,
        error: new Error('Save received. Reopen this editor to verify its source; it will not be submitted again.') });
      return false;
    }
    const adapter = this.options.source;
    if (!adapter) { this.publish({ ...this.snapshot, saving: false, dirty: true, conflicted: true, error: conflictError() }); return false; }
    const floor = this.sourceCursor, attachment = this.attachmentGeneration;
    try {
      const next = await adapter.refresh();
      if (generation !== this.generation || attachment !== this.attachmentGeneration) return false;
      if (!next.cursor) throw new Error('来源刷新缺少资源游标，无法核实保存顺序。');
      if (!this.retiredEpochs.has(next.cursor.epoch) && floor?.epoch === next.cursor.epoch && next.cursor.version < floor.version) throw new Error('来源刷新返回了旧版本，请重试核对。');
      // Stream events can overtake the causal read. Keep their proven newer data.
      const overtaken = this.retiredEpochs.has(next.cursor.epoch)
        || (this.sourceCursor?.epoch === next.cursor.epoch && this.sourceCursor.version > next.cursor.version);
      if (!overtaken) {
        // A receipt may be the final revision after an intermediate source. Never
        // blacklist it merely because the intermediate arrived before the reply.
        if (next.revision !== undefined) this.superseded.delete(next.revision);
        this.observe(next);
      }
      this.completeReconciliation();
      return true;
    } catch (cause) {
      if (generation !== this.generation || attachment !== this.attachmentGeneration) return false;
      this.publish({ ...this.snapshot, saving: false, dirty: true, conflicted: true, error: cause instanceof Error ? cause : new Error(String(cause)) });
      return false;
    }
  }
  private async acceptReceipt(receipt: void | NoteDraftReceipt<Value>, value: Value, intent: NonNullable<NoteDraftController<Value>['intent']>, generation: number, command: boolean, sourceBacked: boolean): Promise<boolean> {
    if (generation !== this.generation) return false;
    this.saveConfirmed = true;
    const receiptRevision = receipt && 'revision' in receipt ? receipt.revision : undefined;
    const sourceIsReceipt = receiptRevision !== undefined && Object.is(this.sourceRevision, receiptRevision);
    const baseline = receipt && 'value' in receipt ? receipt.value as Value : sourceIsReceipt ? this.source : value;
    const sourceChanged = this.sourceRevision !== undefined || intent.revision !== undefined
      ? !Object.is(this.sourceRevision, intent.revision) : !this.same(this.source, intent.baseline);
    const confirmed = this.sourceConfirms(receiptRevision);
    this.baseline = baseline;
    this.revision = receiptRevision !== undefined ? receiptRevision : intent.revision;
    this.versioned ||= receiptRevision !== undefined;
    this.waitingForRevision = this.versioned && receiptRevision === undefined && (!command || sourceBacked);
    if (intent.revision !== undefined && receiptRevision !== undefined && !Object.is(intent.revision, receiptRevision)) this.superseded.add(intent.revision);
    this.intent = undefined;
    const currentValue = this.same(this.snapshot.value, value) ? baseline : this.snapshot.value;
    this.snapshot = { value: currentValue, dirty: !this.same(currentValue, baseline), saving: true, conflicted: false, error: undefined };
    if (((!command || sourceBacked) && sourceChanged && !confirmed) || this.waitingForRevision || (sourceBacked && !confirmed)) {
      this.reconciliation = { revision: receiptRevision };
      this.publish({ ...this.snapshot, dirty: true, conflicted: true });
      return this.refreshSource(generation);
    }
    if (confirmed && !sourceIsReceipt) {
      this.completeReconciliation();
    } else {
      this.source = baseline; this.sourceRevision = this.revision;
      this.sourceFence = confirmed || command && !sourceBacked ? undefined : { revision: receiptRevision };
      this.publish({ ...this.snapshot, saving: false });
    }
    return this.attached;
  }
  /** Restore only a durable execution fact. Source equality is not proof of a save. */
  private verifyCommandReceipt(): Promise<boolean> {
    if (this.pending) return this.pending.promise;
    const command=this.options.command, intent=this.intent;
    const binding=command && (command.action as typeof command.action & {[noteActionBinding]?:NoteActionBinding})[noteActionBinding];
    if (!command || !binding || !intent || this.commandIntent?.name !== binding.name) {
      this.reportRecoveryError(new Error('The interrupted save has no matching typed command receipt. Review it before discarding; it will not be replayed.'));
      return Promise.resolve(false);
    }
    const generation=this.generation, attachment=this.attachmentGeneration, abort=new AbortController();
    let receiptRead=false;
    const mutation = this.mutationIntent ??= new CommandIntent(intent.requestId,binding,true);
    const promise=mutation.verify(abort.signal).then(result=>{
      receiptRead=true;
      if(generation!==this.generation || attachment!==this.attachmentGeneration)return false;
      if (this.identityOnly) {
        // The omitted draft/input is never passed to author code, including receipt projections.
        this.commandReceipt=result === undefined ? {} : {result}; this.retainReceipt=!this.options.source;
        this.recoveryUncertain=false; this.identityOnly=false; this.intent=undefined; this.saveConfirmed=true;
        if (this.options.source) { this.reconciliation={revision:undefined}; return this.refreshSource(generation); }
        this.publish({...this.snapshot,dirty:!this.same(this.snapshot.value,this.baseline),saving:false,conflicted:false,error:undefined});
        return this.attached;
      }
      const receipt=command.receipt?.(result,intent.value,{key:this.options.key,baseline:intent.baseline,revision:intent.revision,requestId:intent.requestId,signal:abort.signal}) ?? {value:intent.value};
      this.commandReceipt=result === undefined ? {} : {result}; this.retainReceipt = !this.options.source; this.recoveryUncertain=false;
      return this.acceptReceipt(receipt,intent.value,intent,generation,true,!!this.options.source);
    }).catch(cause=>{
      if(generation!==this.generation || attachment!==this.attachmentGeneration)return false;
      if(!receiptRead && actionNotExecuted(cause)){
        this.recoveryUncertain=false; this.identityOnly=false;
        this.commandIntent=undefined; this.intent=undefined; this.mutationIntent=undefined;
      }
      this.publish({...this.snapshot,saving:false,conflicted:this.recoveryUncertain,error:cause instanceof Error?cause:new Error(String(cause))});return false;
    }).finally(()=>{if(this.pending?.promise===promise)this.pending=undefined;});
    this.pending={abort,promise};this.publish({...this.snapshot,saving:true,error:undefined});return promise;
  }
  save = (override?: NoteDraftOptions<Value>): Promise<boolean> => {
    if (!this.attached) return Promise.resolve(false);
    if (this.recoveryPending) return this.recoveryPending.then(() => this.save(override));
    if (this.recoveryFailure) { this.reportRecoveryError(this.recoveryFailure); return Promise.resolve(false); }
    if (this.recoveryUncertain) return this.verifyCommandReceipt();
    if (this.pending) return this.pending.promise;
    if (!this.snapshot.dirty && this.commandReceipt && !this.reconciliation) return Promise.resolve(true);
    if (!this.reconciliation && this.options.source && (!this.options.source.ready || this.options.source.error)) {
      this.publish({ ...this.snapshot, error: this.options.source.error ?? new Error('来源尚未读取完成，暂时不能保存。') });
      return Promise.resolve(false);
    }
    if (this.waitingForRevision && !this.reconciliation) {
      this.publish({ ...this.snapshot, error: new Error('保存的基线版本仍未知；请 reset 到已核实来源后再编辑。') });
      return Promise.resolve(false);
    }
    const generation = this.generation;
    const abort = new AbortController();
    if (this.reconciliation) {
      const attachment = this.attachmentGeneration;
      const promise = Promise.resolve().then(() => generation === this.generation && attachment === this.attachmentGeneration ? this.refreshSource(generation) : false).finally(() => { if (this.pending?.promise === promise) this.pending = undefined; });
      this.pending = { abort, promise };
      this.publish({ ...this.snapshot, saving: true, error: undefined });
      return promise;
    }
    const value = this.snapshot.value;
    if (!this.intent || !this.same(this.intent.value, value) || !this.same(this.intent.baseline, this.baseline) || !Object.is(this.intent.revision, this.revision)) {
      this.intent = { value, baseline: this.baseline, revision: this.revision, requestId: `draft-${crypto.randomUUID()}` };
      this.identityOnly=false; this.commandIntent=undefined; this.commandReceipt=undefined; this.mutationIntent=undefined;
    }
    const behavior = override ?? this.options;
    const intent = this.intent, save = behavior.save, command = behavior.command, key = this.options.key, sourceBacked = !!behavior.source;
    const context = { key, baseline: intent.baseline, revision: intent.revision, requestId: intent.requestId, signal: abort.signal };
    let commandInput: unknown;
    if (command) {
      try {
        const binding = (command.action as typeof command.action & {[noteActionBinding]?:NoteActionBinding})[noteActionBinding];
        if (!binding) throw new Error('Draft commands must use a typed note action');
        commandInput = JSON.parse(JSON.stringify(command.input(value, context)));
        this.commandIntent = { name: binding.name, input: commandInput };
      } catch (cause) {
        this.intent=undefined;this.commandIntent=undefined;
        this.publish({...this.snapshot,saving:false,error:cause instanceof Error?cause:new Error(String(cause))});
        return Promise.resolve(false);
      }
    }
    this.invocationStarted = false;
    let commandAccepted=false;
    const promise = Promise.resolve().then(async () => {
      if (generation !== this.generation || abort.signal.aborted) return;
      if (command && this.beforeSubmit) await this.beforeSubmit();
      if (generation !== this.generation || abort.signal.aborted) return;
      this.invocationStarted = true;
      if (!command) return save!(value, context);
      const binding = (command.action as typeof command.action & {[noteActionBinding]:NoteActionBinding})[noteActionBinding];
      const mutation = this.mutationIntent ??= new CommandIntent(intent.requestId,binding);
      return mutation.run(command.action, commandInput).then(result => {
        commandAccepted=true;
        if (generation !== this.generation) return;
        const receipt = command.receipt?.(result,value,context) ?? { value };
        this.commandReceipt = result === undefined ? {} : { result }; this.retainReceipt = !sourceBacked;
        return receipt;
      });
    }).then(async receipt => {
      return this.acceptReceipt(receipt,value,intent,generation,!!command,sourceBacked);
    }).catch(cause => {
      if (generation !== this.generation) return false;
      if (!this.invocationStarted || !commandAccepted && actionNotExecuted(cause)) { this.commandIntent=undefined; this.intent=undefined; this.mutationIntent=undefined; }
      this.recoveryUncertain = !!this.commandIntent && !this.commandReceipt;
      this.publish({ ...this.snapshot, saving: false, conflicted: this.recoveryUncertain, error: cause instanceof Error ? cause : new Error(String(cause)) });
      return false;
    }).finally(() => { if (this.pending?.promise === promise) this.pending = undefined; });
    this.pending = { abort, promise };
    this.publish({ ...this.snapshot, saving: true, error: undefined });
    return promise;
  };
  dispose() { this.detach(); this.generation++; this.pending?.abort.abort(); this.pending = undefined; }
}

import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { NativeAgentTaskRequest, ManagedTaskRef, ManagedTaskSnapshot } from '../../sdk/runtime/src/managed-tasks';
import type { AccessContext, AgentHost, AgentResult, JsonValue, RuntimeCaller } from './types';
import type { CoreStore } from '../core/store';
import type { RecordSnapshot, RecordCommitWrite } from '../core/types';
import { type NoteTriggerRuntime, type InvocationOutcome, invocationOrigin } from './triggers';
import { SerialLanes } from '../execution/serial-lanes';
import { admitExecution, inferenceExecutionId } from '../execution/receipts';
import { capabilityValidator } from './capability-validation';

export const MANAGED_JOB_PREFIX = '__worka:managed-job:';
const JOB = MANAGED_JOB_PREFIX;
export const MANAGED_JOB_ACTIVE_PREFIX = '__worka:managed-job-active:';
const ACTIVE = MANAGED_JOB_ACTIVE_PREFIX;
/** The admission limit bounds both active pointers and the live projection. */
export const MANAGED_JOB_LIMIT = 1024;
const LATEST = '__worka:managed-job-latest:';
const OWNER = '__worka:managed-job-owner:';
const DEDUPE = '__worka:managed-job-dedupe:';
const CAPACITY = '__worka:managed-job-capacity';
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const ownerPrefix = (id: string) => OWNER + digest(id) + ':';
export const latestManagedJobKey = (noteId: string) => LATEST + digest(noteId);
export interface ManagedJob {
  id: string; ownerId: string; noteId: string; codeVersion: string; requestId: string;
  sourceAction?: string;
  input: NativeAgentTaskRequest; caller: RuntimeCaller;
  status: 'queued' | 'dispatching' | 'running' | 'settled' | 'completing' | 'completed' | 'failed' | 'unknown';
  runId: string; cancelRequested?: boolean; cancelConfirmed?: boolean; result?: AgentResult; completionId?: string; error?: string; finishedAt?: number;
  executionSlotReleased?: true;
}
export interface ManagedJobsOptions {
  core: CoreStore;
  agent: AgentHost;
  invocations: NoteTriggerRuntime;
  admitted(noteId: string, codeVersion: string): Promise<boolean>;
  onError?(error: unknown): void;
}
/** Long work belongs to the host. Neither a note process nor an action slot waits for it. */
export class NoteManagedJobs {
  private readonly core: CoreStore;
  private readonly lanes = new SerialLanes<string>();
  private readonly running = new Map<string, Promise<void>>();
  private cursor?: string;
  private closed = false;
  private polling?: Promise<void>;
  constructor(private readonly options: ManagedJobsOptions) { this.core = options.core; }

  canCancelRunning(): boolean { return typeof this.options.agent.stop === 'function'; }

  async runAgent(input: NativeAgentTaskRequest, {access, requestId, sourceAction}: {access: AccessContext; requestId: string; sourceAction?: string}): Promise<ManagedTaskRef> {
    if (this.closed) throw new Error('Managed task admission is closed');
    if (input.mode !== undefined && input.mode !== 'infer') throw new Error('Unknown managed task mode');
    if (input.title !== undefined && (typeof input.title !== 'string' || !input.title.trim() || input.title.length > 128)) throw new Error('Managed task title must be a nonempty bounded string');
    if (input.mode === 'infer') {
      if (!this.options.agent.infer) throw new Error('Managed inference is unavailable');
      const allowed = new Set(['prompt', 'requestId', 'noteId', 'locale']);
      if (Object.keys(input.request).some(key => !allowed.has(key))) throw new Error('Inference accepts only prompt, identity and locale');
    }
    if (input.dedupeKey !== undefined && (typeof input.dedupeKey !== 'string' || !input.dedupeKey.trim() || input.dedupeKey.length > 256)) throw new Error('Managed task dedupeKey must be a nonempty bounded string');
    if (input.cooldownMs !== undefined && (!Number.isSafeInteger(input.cooldownMs) || input.cooldownMs < 0 || input.cooldownMs > 30 * 24 * 60 * 60 * 1000)) throw new Error('Managed task cooldownMs is invalid');
    if (input.output !== undefined && (!input.output || typeof input.output !== 'object' || Array.isArray(input.output))) throw new Error('Managed task output schema is invalid');
    const inputBytes = Buffer.byteLength(JSON.stringify(input));
    if (inputBytes > 128 * 1024) throw new Error(`Managed task input exceeds platform budget (${inputBytes} bytes > ${128 * 1024} bytes limit)`);
    if (!await this.options.admitted(access.noteId, access.version)) throw new Error('Managed task publication is unavailable');
    const id = digest([access.noteId, requestId]);
    return this.lanes.run('admission', async () => {
      const previous = await this.core.readRecord<ManagedJob>('records', JOB + id);
      if (previous) {
        if (!isDeepStrictEqual(previous.value.input, input) || previous.value.codeVersion !== access.version) throw new Error('Managed task identity was reused');
        return {id, status:'queued'};
      }
      const dedupeKey = input.dedupeKey ? DEDUPE + digest([access.noteId, input.dedupeKey]) : undefined;
      const pointer = dedupeKey ? await this.core.readRecord<{id:string}>('records', dedupeKey) : undefined;
      if (pointer) {
        const existing = await this.core.readRecord<ManagedJob>('records', JOB + pointer.value.id);
        if (existing) {
          const job = existing.value;
          const cooling = (job.input.cooldownMs ?? 0) > 0;
          if (!['completed', 'failed'].includes(job.status) || cooling && job.finishedAt !== undefined && job.finishedAt + job.input.cooldownMs! > Date.now()) return {id:job.id,status:'queued'};
        }
      }
      const ownerId = access.caller.invocationId ?? access.caller.requestId ?? requestId;
      const count = await this.core.queryRecords('records', {prefix:ownerPrefix(ownerId),limit:33});
      if (count.rows.length >= 32) throw new Error('An operation may directly own at most 32 managed tasks');
      const capacity = await this.core.readRecord<{pending:number; active?:number}>('records', CAPACITY);
      if ((capacity?.value.pending ?? 0) >= MANAGED_JOB_LIMIT) throw new Error('Managed task capacity exceeded');
      const job: ManagedJob = {id, ownerId, noteId:access.noteId, codeVersion:access.version, requestId,
        ...(sourceAction ? {sourceAction} : {}), input, caller:access.caller,
        status:'queued', runId:`note-job:${id}`};
      await this.core.commitRecords([
        {table:'records',key:JOB+id,value:job,expectedRevision:null},
        {table:'records',key:ACTIVE+id,value:{id},expectedRevision:null},
        {table:'records',key:ownerPrefix(ownerId)+id,value:{id},expectedRevision:null},
        ...(dedupeKey ? [{table:'records',key:dedupeKey,value:{id},expectedRevision:pointer?.revision ?? null} as const] : []),
        {table:'records',key:CAPACITY,value:{pending:(capacity?.value.pending ?? 0)+1,active:capacity?.value.active ?? 0},expectedRevision:capacity?.revision ?? null},
      ]);
      return {id,status:'queued'};
    });
  }

  private async ownedJob(id: string, access: AccessContext) {
    const row=await this.core.readRecord<ManagedJob>('records',JOB+id);
    if(!row || row.value.noteId!==access.noteId) throw new Error('Managed task is unavailable');
    return row;
  }
  /** Read the host-owned identity; callers never reconstruct a native run id. */
  async result(id: string, {access}: {access:AccessContext}): Promise<ManagedTaskSnapshot> {
    const {value:job}=await this.ownedJob(id,access);
    if(job.result) return {id,status:job.result.status,result:job.result,
      ...(job.status === 'completed' || job.status === 'failed' ? {outcome:{status:job.status,...(job.status === 'failed' && job.error ? {error:job.error} : {})}} : {})};
    if(job.status==='queued') return {id,status:'queued'};
    if(job.status==='dispatching' || job.status==='unknown') return {id,status:'unknown'};
    const result=await this.options.agent.result(job.runId,{wait:false,access:{...access,version:job.codeVersion}});
    return {id,status:result.status,result};
  }
  async cancel(id: string, {access}: {access:AccessContext}): Promise<void> {
    if(access.caller.dryRun || access.caller.replay) throw new Error('Trial execution cannot cancel managed tasks');
    return this.lanes.run('job:'+id,async()=>{
      const row=await this.ownedJob(id,access),job=row.value;
      if(job.result || ['completed','failed'].includes(job.status)) return;
      if(job.cancelRequested) {if(!job.cancelConfirmed)throw new Error('Cancellation outcome is unknown; inspect the original task');return;}
      if(job.status==='queued') {
        await this.core.writeRecord('records',row.key,{...job,status:'settled',cancelRequested:true,cancelConfirmed:true,result:{runId:job.runId,status:'cancelled'}},{expectedRevision:row.revision});
        return;
      }
      if(job.status==='unknown' || job.status==='dispatching') throw new Error('Reconcile the original dispatch before cancelling');
      if(!this.options.agent.stop) throw new Error('Managed task cancellation is unavailable');
      await this.core.writeRecord('records',row.key,{...job,cancelRequested:true},{expectedRevision:row.revision});
      // Persist intent before the side effect. A lost cancellation reply is
      // reconciled through result(), never a second stop or new agent run.
      await this.options.agent.stop(job.runId,{access:{...access,version:job.codeVersion}});
      const current=await this.ownedJob(id,access);
      await this.core.writeRecord('records',current.key,{...current.value,cancelConfirmed:true},{expectedRevision:current.revision});
      return;
    });
  }

  /** Only direct ownership participates in an interval's completion boundary. */
  async ownedOutcome(ownerId: string, result?: JsonValue): Promise<InvocationOutcome> {
    const pointers = await this.core.queryRecords<{id:string}>('records', {prefix:ownerPrefix(ownerId),limit:33});
    const jobs = await Promise.all(pointers.rows.map(row => this.core.readRecord<ManagedJob>('records', JOB+row.value.id)));
    return this.jobsOutcome(jobs, result);
  }

  /** Host consumers wait for the completion operation, not just the agent turn. */
  async outcome(id: string, noteId: string): Promise<InvocationOutcome> {
    const job = await this.core.readRecord<ManagedJob>('records', JOB + id);
    if (!job || job.value.noteId !== noteId) throw new Error('Managed task is unavailable');
    if (job.value.status === 'dispatching') return {status:'waiting',ownedTasks:[id]};
    return this.jobsOutcome([job]);
  }

  /** Observe the existing shared queue. Never start another polling loop or redispatch. */
  waitFor(id: string, noteId: string, signal: AbortSignal): Promise<InvocationOutcome> {
    return new Promise((resolve, reject) => {
      let done = false;
      const finish = (outcome?: InvocationOutcome, error?: unknown) => {
        if (done) return;
        done = true; unsubscribe(); signal.removeEventListener('abort', abort);
        if (error !== undefined) reject(error); else resolve(outcome!);
      };
      const inspect = async () => {
        try { const outcome = await this.outcome(id, noteId); if (outcome.status !== 'waiting') finish(outcome); }
        catch (error) { finish(undefined, error); }
      };
      const abort = () => {
        void (async () => {
          try {
            const job = await this.core.readRecord<ManagedJob>('records', JOB + id);
            if (!job || job.value.noteId !== noteId) throw new Error('Managed task is unavailable');
            await this.cancel(id, {access:{noteId,version:job.value.codeVersion,caller:{kind:'system'}}});
            // Cancellation still has a durable completion to deliver. Shutdown
            // must not wait for a scheduler clock that has already stopped.
            finish({status:'unknown',ownedTasks:[id],error:'Managed task cancellation awaits completion'});
          } catch (error) { finish({status:'unknown',ownedTasks:[id],error:error instanceof Error ? error.message : String(error)}); }
        })();
      };
      const unsubscribe = this.core.subscribe('records', inspect);
      signal.addEventListener('abort', abort, {once:true});
      if (signal.aborted) abort(); else void inspect();
    });
  }

  private async jobsOutcome(jobs: Array<RecordSnapshot<ManagedJob> | undefined>, result?: JsonValue): Promise<InvocationOutcome> {
    if (jobs.some(job => !job || job.value.status === 'unknown' || job.value.status === 'dispatching')) return {status:'unknown',ownedTasks:jobs.filter(Boolean).map(job=>job!.value.id),error:'An owned task requires receipt reconciliation'};
    for (const job of jobs) {
      if (job?.value.status === 'settled' && !await this.options.admitted(job.value.noteId, job.value.codeVersion))
        return {status:'unknown',ownedTasks:jobs.filter(Boolean).map(item=>item!.value.id),error:'Completion awaits its original publication'};
      if (job?.value.status === 'completing' && job.value.completionId) {
        const completion = await this.options.invocations.getInvocation(job.value.completionId);
        if (!completion || completion.status === 'unknown')
          return {status:'unknown',ownedTasks:jobs.filter(Boolean).map(item=>item!.value.id),error:'Owned completion requires reconciliation'};
        if (completion.status === 'blocked')
          return {status:'failed',error:completion.error ?? 'Managed task completion was blocked'};
      }
    }
    const failed = jobs.find(job => job?.value.status === 'failed');
    if (failed) return {status:'failed',error:failed.value.error ?? 'An owned task failed'};
    const pending = jobs.filter(job => job?.value.status !== 'completed');
    return pending.length ? {status:'waiting',ownedTasks:pending.map(job => job!.value.id),...(result === undefined ? {} : {result})}
      : {status:'completed',...(result === undefined ? {} : {result})};
  }

  tick(): Promise<void> {
    if (this.closed) return Promise.resolve();
    if (this.polling) return this.polling;
    const work = this.poll(); this.polling = work;
    void work.finally(() => { if (this.polling === work) this.polling = undefined; }).catch(() => {});
    return work;
  }
  private async poll(): Promise<void> {
    if (this.running.size >= 4) return;
    const page = await this.core.queryRecords<{id:string}>('records', {prefix:ACTIVE,limit:4-this.running.size,cursor:this.cursor});
    this.cursor = page.nextCursor;
    for (const pointer of page.rows) {
      if (this.closed || this.running.size >= 4) break;
      const id = pointer.value.id;
      if (this.running.has(id)) continue;
      const work = this.advance(id).catch(error => this.options.onError?.(error));
      this.running.set(id,work);
      void work.finally(() => this.running.delete(id));
    }
  }
  private advance(id: string): Promise<void> { return this.lanes.run('job:'+id,()=>this.advanceLocked(id)); }
  private async advanceLocked(id: string): Promise<void> {
    let row = await this.core.readRecord<ManagedJob>('records', JOB+id);
    if (!row) return;
    const requestId = `note-job:${id}`;
    // Inference admits this request under a namespaced execution ID. Older
    // dispatching/unknown jobs kept only the request ID until acknowledgement.
    const executionId = row.value.input.mode === 'infer' && row.value.runId === requestId
      ? inferenceExecutionId(requestId) : row.value.runId;
    if (row.value.status === 'queued') {
      if (!await this.options.admitted(row.value.noteId,row.value.codeVersion)) return;
      const claimed = await this.lanes.run('admission', async () => {
        const capacity = await this.core.readRecord<{pending:number;active?:number}>('records',CAPACITY);
        if (!capacity || (capacity.value.active ?? 0) >= 4) return;
        const value = {...row!.value,status:'dispatching' as const,runId:executionId};
        await this.core.commitRecords([{table:'records',key:row!.key,value,expectedRevision:row!.revision},
          {table:'records',key:CAPACITY,value:{...capacity.value,active:(capacity.value.active ?? 0)+1},expectedRevision:capacity.revision}]);
        return this.core.readRecord<ManagedJob>('records',row!.key);
      });
      if (!claimed) return;
      row = claimed;
      try {
        const request = {...row.value.input.request,noteId:row.value.noteId,requestId};
        const options = {access:{noteId:row.value.noteId,version:row.value.codeVersion,caller:row.value.caller}};
        const ref = row.value.input.mode === 'infer'
          ? await this.options.agent.infer!(request, options)
          : await this.options.agent.run(request, options);
        row = await this.core.writeRecord('records',row.key,{...row.value,status:'running' as const,runId:ref.id},{expectedRevision:row.revision});
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const refused = (error as {data?:{confirmedNotDispatched?:boolean}} | null)?.data?.confirmedNotDispatched === true;
        // A proven admission refusal can deliver failure immediately. An
        // uncertain send only reconciles the already-persisted request.
        row = await this.core.writeRecord('records',row.key,{...row.value,status:refused ? 'running' as const : 'unknown' as const,error:message,
          ...(refused ? {result:{runId:row.value.runId,status:'failed' as const,error:message}} : {})},{expectedRevision:row.revision});
      }
    }
    if (row.value.status === 'dispatching' || row.value.status === 'unknown' || row.value.status === 'running') {
      if (row.value.status !== 'running' && !row.value.result) {
        const receipt = await this.core.getExecutionReceipt(executionId);
        if (!receipt) {
          if (row.value.status !== 'unknown') await this.core.writeRecord('records',row.key,{...row.value,status:'unknown',error:'Dispatch interrupted; inspect the original request'},{expectedRevision:row.revision});
          return;
        }
        if (executionId !== row.value.runId) {
          row = await this.core.writeRecord('records', row.key, {...row.value, runId: executionId}, {expectedRevision: row.revision});
        }
      }
      const {result, stopped} = await this.observeAgent(row.value);
      if (result.status === 'unknown') {
        const release = stopped || row.value.executionSlotReleased === true;
        if (release) {
          await this.retireStopped(row, result.error);
          return;
        }
        if (row.value.status !== 'unknown' || row.value.error !== result.error) {
          const {error: _error, ...rest} = row.value;
          await this.updateExecutionSlot(row, {...rest,status:'unknown',...(result.error === undefined ? {} : {error:result.error})}, false);
        }
        return;
      }
      if (!['completed','failed','cancelled'].includes(result.status)) {
        if (row.value.status !== 'running' || row.value.error !== result.error) {
          const {error: _error, ...rest} = row.value;
          await this.updateExecutionSlot(row, {...rest,status:'running',...(result.error === undefined ? {} : {error:result.error})}, false);
        }
        return;
      }
      // Save the terminal result and release the external execution slot even
      // when its original publication is no longer active. Never reinterpret
      // the completion reference using newly published code.
      row = await this.updateExecutionSlot(row, {...row.value,status:'settled',result}, true);
    }
    if (row.value.status === 'settled') {
      if (row.value.input.output && row.value.result?.status === 'completed') {
        const validate = capabilityValidator(row.value.input.output);
        if (!validate(row.value.result.value)) {
          await this.finish(row, 'failed', `Managed task output is invalid: ${validate.errors?.[0]?.message ?? 'schema validation failed'}`);
          return;
        }
      }
      if (!await this.options.admitted(row.value.noteId,row.value.codeVersion)) return;
      const cause = row.value.caller.invocationCause ?? {workId:row.value.ownerId,depth:0};
      const origin = invocationOrigin(row.value.caller);
      const staged = await this.options.invocations.stageInvocation({noteId:row.value.noteId,expectedCodeVersion:row.value.codeVersion,target:row.value.input.onComplete,
        ...(origin ? {origin} : {}),
        requestId:`${row.value.requestId}:complete`,input:{taskId:id,result:row.value.result!,
          ...(row.value.input.request.requestId ? {requestId:row.value.input.request.requestId} : {}),
          ...(row.value.input.request.delegationId ? {delegationId:row.value.input.request.delegationId} : {})} as unknown as JsonValue,timing:{afterMs:0},
        cause:{...cause,parentId:id,depth:cause.depth+1}});
      await this.core.commitRecords([...staged.writes,{table:'records',key:row.key,expectedRevision:row.revision,
        value:{...row.value,status:'completing',completionId:staged.id}}],{checks:staged.checks});
      return;
    }
    if (row.value.status === 'completing' && row.value.completionId) {
      const completion = await this.options.invocations.getInvocation(row.value.completionId);
      if (!completion || completion.status === 'unknown') {
        // Keep the linkage so a later receipt resolution can still finish this parent.
        return;
      }
      if (completion.status === 'blocked') {
        const error = completion.error ?? 'Managed task completion was blocked';
        await admitExecution(this.core, {id:`note-job-completion:${row.value.id}`,kind:'action',noteId:row.value.noteId,
          componentId:row.value.input.onComplete.name,status:'failed',startedAt:completion.createdAt,
          finishedAt:completion.finishedAt ?? completion.createdAt,error,repairable:'manual'}, {expectedRevision:null});
        await this.finish(row,'failed',error);
        return;
      }
      if (completion.status !== 'completed' && completion.status !== 'failed') return;
      // Completion invocations live in the records store, while run.failures
      // projects the execution store. Persist the terminal result first: a
      // crash before finishing the job can replay this admission safely.
      await admitExecution(this.core, {id:`note-job-completion:${row.value.id}`,kind:'action',noteId:row.value.noteId,
        componentId:row.value.input.onComplete.name,status:completion.status,startedAt:completion.createdAt,
        finishedAt:completion.finishedAt ?? completion.createdAt,...(completion.error ? {error:completion.error} : {}),
        ...(completion.status === 'failed' ? {repairable:'manual'} : {})}, {expectedRevision:null});
      await this.finish(row,completion.status,completion.error);
    }
  }
  private async observeAgent(job: ManagedJob): Promise<{result:AgentResult; stopped:boolean}> {
    if (job.result) return {result:job.result,stopped:false};
    try {
      const result = await this.options.agent.result(job.runId, {wait:false,access:{noteId:job.noteId,version:job.codeVersion,caller:job.caller}});
      return {result,stopped:result.interrupted === true};
    } catch (error) {
      const receipt = await this.core.getExecutionReceipt(job.runId);
      // Active execution metadata is retained. A receipt alone preserves the
      // uncertainty of the outcome even after that stopped run ages out.
      if (receipt?.executionId === job.runId && ['ambiguous','unknown'].includes(receipt.status)
        && !await this.core.getExecutionMeta(job.runId)) {
        return {result:{runId:job.runId,status:'unknown',error:job.error ?? 'Execution outcome is uncertain'},stopped:true};
      }
      throw error;
    }
  }

  private updateExecutionSlot(row: RecordSnapshot<ManagedJob>, next: ManagedJob, released: boolean) {
    const {executionSlotReleased: _previous, ...value} = next;
    const updated: ManagedJob = released ? {...value,executionSlotReleased:true} : value;
    const expectedRevision = row.revision;
    if (released === Boolean(row.value.executionSlotReleased))
      return this.core.writeRecord('records',row.key,updated,{expectedRevision});
    // Capacity tracks execution, while the original job keeps its receipt and
    // dedupe fence. Change the counter and slot ownership together.
    return this.lanes.run('admission',async () => {
      const capacity = await this.core.readRecord<{pending:number;active?:number}>('records',CAPACITY);
      await this.core.commitRecords([{table:'records',key:row.key,value:updated,expectedRevision},
        ...(capacity ? [{table:'records' as const,key:CAPACITY,expectedRevision:capacity.revision,
          value:{...capacity.value,active:Math.max(0,(capacity.value.active ?? 0)+(released ? -1 : 1))}}] : [])]);
      return (await this.core.readRecord<ManagedJob>('records',row.key))!;
    });
  }

  private async retireStopped(row: RecordSnapshot<ManagedJob>, error?: string) {
    await this.lanes.run('admission', async () => {
      const capacity = await this.core.readRecord<{pending:number; active?:number}>('records', CAPACITY);
      const active = await this.core.readRecord('records', ACTIVE + row.value.id);
      const {error: _error, ...rest} = row.value;
      const updated: ManagedJob = {...rest, status: 'unknown', executionSlotReleased: true, ...(error === undefined ? {} : {error})};
      const releaseActive = !row.value.executionSlotReleased;
      const releasePending = Boolean(active);
      const writes: RecordCommitWrite[] = [{table: 'records', key: row.key, expectedRevision: row.revision, value: updated}];
      if (active) writes.push({table: 'records', key: active.key, expectedRevision: active.revision, delete: true});
      if (capacity && (releaseActive || releasePending)) writes.push({table: 'records', key: CAPACITY, expectedRevision: capacity.revision,
        value: {pending: Math.max(0, capacity.value.pending - (releasePending ? 1 : 0)),
          active: Math.max(0, (capacity.value.active ?? 0) - (releaseActive ? 1 : 0))}});
      await this.core.commitRecords(writes);
    });
  }

  private async finish(row: RecordSnapshot<ManagedJob>, status: 'completed'|'failed', error?: string) {
    await this.lanes.run('admission',async () => {
      const capacity = await this.core.readRecord<{pending:number; active?:number}>('records',CAPACITY);
      const active = await this.core.readRecord('records',ACTIVE+row.value.id);
      const latest = await this.core.readRecord<{id:string}>('records', latestManagedJobKey(row.value.noteId));
      const writes: RecordCommitWrite[] = [{table:'records',key:row.key,expectedRevision:row.revision,value:{...row.value,status,finishedAt:Date.now(),...(error ? {error} : {})}}];
      writes.push({table:'records',key:latestManagedJobKey(row.value.noteId),expectedRevision:latest?.revision ?? null,value:{id:row.value.id}});
      if (active) writes.push({table:'records',key:active.key,expectedRevision:active.revision,delete:true});
      if (capacity) writes.push({table:'records',key:capacity.key,expectedRevision:capacity.revision,value:{...capacity.value,pending:Math.max(0,capacity.value.pending-1)}});
      await this.core.commitRecords(writes);
    });
  }
  /** Pending external work has no independent completion ingress yet. */
  async parkSnapshot(): Promise<{idle:boolean}> {
    if(this.running.size || this.polling) return {idle:false};
    const pending=await this.core.queryRecords('records',{prefix:ACTIVE,limit:1});
    return {idle:pending.rows.length===0 && !this.running.size && !this.polling};
  }
  async drain() { await this.polling; await Promise.allSettled([...this.running.values()]); }
  async close() { this.closed = true; await this.drain(); }
}

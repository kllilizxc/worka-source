import { randomUUID } from 'node:crypto';
import type { CoreStore } from './core/store';
import type { HarnessAdapter } from './harness';
import { createDecisionState, decide, DEFAULT_DECISIONS_MODEL, type DecisionBackend, type DecisionUsage } from './decide';
import { SerialLanes } from './execution/serial-lanes';
import { nativeErrorClass } from './failure-classification';

const KEY = 'decisions:settings';
const LAST_ERROR = 'decisions:last-error';
const NON_OPENAI_DECISIONS_MODEL = /^(?:gemini|claude|deepseek|qwen|kimi|glm|doubao|yi)-/i;
export const DECISION_CALL_LOG_PREFIX = 'decisions:call:';

function resolveDecisionsModel(value: unknown): string {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  return trimmed && !NON_OPENAI_DECISIONS_MODEL.test(trimmed) ? trimmed : DEFAULT_DECISIONS_MODEL;
}
export interface DecisionCallLogRecord {
  id: string;
  at: number;
  backend: DecisionBackend;
  ok: boolean;
  errorClass?: string;
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
}
export interface DecisionConfig { model: string; experimental: boolean }
export interface DecisionStatus extends DecisionConfig {
  configured: boolean;
  path: 'openai' | 'fallback';
  lastError?: string;
  today: { calls: number; inputTokens: number; outputTokens: number };
}
export class DecisionSettings {
  readonly state = createDecisionState();
  private readonly lanes = new SerialLanes();
  constructor(private readonly core: Pick<CoreStore,'readRecord'|'writeRecord'>,
    private readonly native: Pick<HarnessAdapter,'decisionCredential'|'setDecisionCredential'>) {}
  async options() {
    const [config, key] = await Promise.all([this.config(), this.native.decisionCredential().catch(() => { this.state.lastError='Credential storage unavailable';return undefined; })]);
    let admittedKey=key;
    return { ...config, key, getKey: async () => admittedKey=await this.native.decisionCredential(), state: this.state,
      onCall: (r: {backend:DecisionBackend;reason:string;usage?:DecisionUsage;failure?:{code?:string;status?:number;message?:string}}) => this.record(r.backend,r.reason,r.usage,admittedKey,r.failure) };
  }
  async config(): Promise<DecisionConfig> {
    const saved = (await this.core.readRecord<Partial<DecisionConfig>>('states',KEY))?.value;
    return { model: resolveDecisionsModel(saved?.model), experimental: saved?.experimental === true };
  }
  async status(): Promise<DecisionStatus> {
    const [config,key] = await Promise.all([this.config(), this.native.decisionCredential()]);
    const day = new Date().toISOString().slice(0,10);
    const [usageRow,errorRow]=await Promise.all([this.core.readRecord<DecisionStatus['today']>('states',`decisions:usage:${day}`),this.core.readRecord<{message:string}>('states',LAST_ERROR)]);
    const today=usageRow?.value ?? {calls:0,inputTokens:0,outputTokens:0};
    const lastError=this.state.lastError || errorRow?.value.message;
    return { ...config, configured: !!key, path: key && config.experimental && this.state.cooldownUntil.openai <= Date.now() && this.state.lastBackend !== 'fallback' ? 'openai' : 'fallback',
      ...(lastError ? {lastError} : {}), today };
  }
  async save(config: { model?: string; experimental: boolean }): Promise<DecisionStatus> {
    const raw = config.model?.trim() ?? '';
    if (raw.length > 128 || /[\r\n]/.test(raw)) throw Error('Invalid Decisions model');
    if (NON_OPENAI_DECISIONS_MODEL.test(raw)) throw Error(`Invalid Decisions model: ${raw} is not an OpenAI model (default: ${DEFAULT_DECISIONS_MODEL})`);
    const model = raw || DEFAULT_DECISIONS_MODEL;
    await this.core.writeRecord('states',KEY,{model,experimental:config.experimental});
    return this.status();
  }
  async setKey(value: string | null): Promise<DecisionStatus> {
    if (value !== null && (!value.trim() || value.length > 4096 || /[\r\n]/.test(value))) throw Error('Invalid API key');
    await this.lanes.run('usage',async()=>{
      await this.native.setDecisionCredential(value?.trim() ?? null);
      this.state.cooldownUntil.openai = 0;
      (this.state.consecutiveFailures ??= {}).openai = 0;
      this.state.lastError = undefined;
      this.state.lastBackend = undefined;
      await this.core.writeRecord('states',LAST_ERROR,{message:''});
    });
    return this.status();
  }
  async record(backend: DecisionBackend, reason: string, usage?: DecisionUsage, expectedKey?: string, failure?: { code?: string; status?: number; message?: string }): Promise<void> {
    await this.lanes.run('usage',async()=>{
      const now=Date.now(), id=randomUUID();
      const day=new Date(now).toISOString().slice(0,10), key=`decisions:usage:${day}`;
      const old=(await this.core.readRecord<DecisionStatus['today']>('states',key))?.value ?? {calls:0,inputTokens:0,outputTokens:0};
      await this.core.writeRecord('states',key,{calls:old.calls+1,inputTokens:old.inputTokens+(usage?.inputTokens??0),outputTokens:old.outputTokens+(usage?.outputTokens??0)});
      const failed = Boolean(failure) || reason.startsWith(`${backend} failed`);
      const errorClass = failed ? nativeErrorClass(failure?.code, failure?.status, failure?.message ?? reason) : undefined;
      await this.core.writeRecord<DecisionCallLogRecord>('records', `${DECISION_CALL_LOG_PREFIX}${now}:${id}`, {
        id,
        at: now,
        backend,
        ok: !failed,
        ...(errorClass ? { errorClass } : {}),
        ...(typeof usage?.inputTokens === 'number' ? { inputTokens: usage.inputTokens } : {}),
        ...(typeof usage?.outputTokens === 'number' ? { outputTokens: usage.outputTokens } : {}),
        ...(typeof usage?.cacheReadTokens === 'number' ? { cachedTokens: usage.cacheReadTokens } : {}),
      }).catch(() => {});
      const currentKey=backend==='openai' && reason.startsWith('openai failed:') ? await this.native.decisionCredential().catch(()=>undefined) : undefined;
      if(failed && (backend!=='openai' || !!expectedKey && currentKey===expectedKey))
        await this.core.writeRecord('states',LAST_ERROR,{message:reason});
    });
  }
  async test(): Promise<{ok:boolean; error?:string; status:DecisionStatus}> {
    const [key,config]=await Promise.all([this.native.decisionCredential(),this.config()]);
    if (!key) return {ok:false,error:'No API key configured',status:await this.status()};
    // Testing always exercises the API, even while the experimental route is off.
    this.state.cooldownUntil.openai=0;
    try {
      await decide({prefix:'Choose the correct simple answer.',input:'The sky is blue.',items:[{id:'test',instructions:'Which color is mentioned?',choices:[{value:'blue'},{value:'red'}]}]},
        {state:this.state,key,model:config.model,experimental:true,apiOnly:true,fallback:async()=>{throw Error('Test has no fallback');},onCall:r=>this.record(r.backend,r.reason,r.usage,key,r.failure)});
      return {ok:true,status:await this.status()};
    } catch(error) {
      const message = this.state.lastError ?? (error instanceof Error ? error.message : 'Test failed');
      this.state.lastError = message;
      return {ok:false,error:message,status:await this.status()};
    }
  }
}

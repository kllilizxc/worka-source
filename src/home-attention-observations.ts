import type { CoreStore } from './core/store';

export const ATTENTION_RUN_PREFIX='home:attention:run:';
export const HOME_BRIEFING_KEY='home:briefing:current';
export const HOME_BRIEFING_RECEIPT_PREFIX='home:attention:briefing:';
export type AttentionUsage={inputTokens:number;outputTokens:number;totalTokens?:number;cacheReadTokens?:number;cacheWriteTokens?:number};
export type NightWork={sourcesProcessed:number;memoryWrites:number;todosChanged:boolean};
export type AttentionRun={
  id:string;
  kind:'filter'|'night';
  status:string;
  startedAt:number;
  finishedAt?:number;
  modelCalls:number;
  backend?:'openai'|'fallback'|'deterministic';
  counts?:{candidates:number;dropped:number;report?:number;later?:number;now?:number};
  usage?:AttentionUsage;
  nightWork?:NightWork;
};
export type PendingHomeBriefing = {
  requestId: string;
  sessionId: string;
  day: string;
  kind: 'daily' | 'away' | 'updates' | 'idle-ideas';
  leftAt?: number;
  content?: string;
  entryIds: Array<{ id: string; version: number }>;
  items: number;
  attempt?: number;
};
export type HomeBriefingDesktop = {
  day?: string;
  postedAt?: number;
  pending?: PendingHomeBriefing;
};
export type HomeBriefing={day?:string;postedAt?:number;desktops?:Record<string,HomeBriefingDesktop>};
export type HomeBriefingReceipt={id:string;desktopId?:string;sessionId:string;at:number;items:number;kind?:'daily'|'away'};
type Core=Pick<CoreStore,'readRecord'|'writeRecord'|'scanRecords'|'getExecution'>;

export async function attentionRuns(core:Core):Promise<AttentionRun[]> {
  const items:AttentionRun[]=[];
  for await(const row of core.scanRecords<AttentionRun>('records',{prefix:ATTENTION_RUN_PREFIX}))items.push(row.value);
  return items.sort((a,b)=>a.startedAt-b.startedAt || a.id.localeCompare(b.id));
}
export async function attentionUsage(core:Core,runId:string|undefined):Promise<AttentionUsage|undefined> {
  if(!runId)return;
  const run=(await core.getExecution(runId))?.value, result=run?.result;
  const usage=result&&typeof result==='object'&&!Array.isArray(result)?(result as {usage?:unknown}).usage:undefined;
  if(!usage||typeof usage!=='object')return;
  const value=usage as Record<string,unknown>;
  const safe=(number:unknown):number|undefined=>typeof number==='number'&&Number.isSafeInteger(number)&&number>=0?number:undefined;
  const inputTokens=safe(value.inputTokens),outputTokens=safe(value.outputTokens);
  if(inputTokens===undefined||outputTokens===undefined)return;
  const cacheReadTokens=safe(value.cacheReadTokens),cacheWriteTokens=safe(value.cacheWriteTokens),totalTokens=safe(value.totalTokens);
  return {inputTokens,outputTokens,...(cacheReadTokens===undefined?{}:{cacheReadTokens}),...(cacheWriteTokens===undefined?{}:{cacheWriteTokens}),
    ...(totalTokens===undefined?{}:{totalTokens})};
}
export async function saveAttentionRun(core:Core,run:AttentionRun):Promise<void>{await core.writeRecord('records',`${ATTENTION_RUN_PREFIX}${run.kind}:${run.id}`,run);}
export async function saveHomeBriefingReceipt(core:Core,receipt:HomeBriefingReceipt):Promise<void>{await core.writeRecord('records',`${HOME_BRIEFING_RECEIPT_PREFIX}${receipt.at}:${receipt.id}`,receipt);}

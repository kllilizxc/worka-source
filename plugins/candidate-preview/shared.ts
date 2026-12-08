import {isDeepStrictEqual} from 'node:util';
import {mutatePreview, previewCandidates, readPreview} from './documents';
import {readFile} from 'node:fs/promises';
import {join, isAbsolute,dirname} from 'node:path';
import {createHash} from 'node:crypto';
import {noteConfigRef} from '@dsh-workbench/runtime/internal';
import {probeLocalPreviewPort, type PreviewCommandRunner} from '../../src/preview';
import type {PreviewWorkflowContext} from '../../src/domain-ports/preview-workflow';
import type {CandidateSpec, SurfaceStatus} from '../../templates/candidate-preview/model';
import {validateCandidateIdentity} from '../../templates/candidate-preview/model';

export interface SharedPreviewConfig {home: string; cli: string}
export interface SharedPreviewOptions {
  readonly now?: () => number;
  readonly idleTimeoutMs?: number;
  readonly activePollMs?: number;
  readonly idlePollMs?: number;
}
type RuntimeStatus = {
  phase:SurfaceStatus['phase'];message?:string;
  checks?:Array<{name:string;ok:boolean;surface?:string}>;verified?:boolean;
  steps?:Array<{step:string;label:string;state:string;detail?:string}>;
  failure?:{message:string;step?:string;log?:string};
};
type RegistrySurface = {name:string;title?:string;url:string;status?:RuntimeStatus};
type Entry = {
  id:string; title:string; adapter?:string; repos?:CandidateSpec['repos']; options?:CandidateSpec['options'];
  argv?:readonly string[];url?:string;
  featureId?:string; candidate?:Partial<CandidateSpec>; archived:boolean; createdAt:string; updatedAt:string;
  desired:'running'|'stopped'; logDir:string;
  status:RuntimeStatus & {url?:string;surfaces?:RegistrySurface[]};
};
type Service = {url:string;token:string;home:string};
const DEFAULT_ACTIVE_POLL_MS = 3_000;
const DEFAULT_IDLE_POLL_MS = 15_000;
const DEFAULT_IDLE_TIMEOUT_MS = 30 * 60_000;
const EXTERNAL_PROBE_TIMEOUT_MS = 750;
const EXTERNAL_PROBE_BATCH = 16;
const TRANSITIONAL_PHASES = new Set<SurfaceStatus['phase']>(['queued', 'preparing', 'starting', 'verifying', 'stopping']);
const digest=(value:string)=>createHash('sha256').update(value).digest('hex');
export const sharedPreviewId=(key:string)=>'candidate-'+digest(key).slice(0,32);

/** URL-only registrations have no launch source for the desk to supervise. */
function externalSurfaces(row: Entry): RegistrySurface[] | undefined {
  if (row.adapter || row.candidate?.adapter || row.argv?.length || row.candidate?.argv?.length) return;
  const url = row.status.url || row.url || row.candidate?.url;
  return row.status.surfaces?.length ? row.status.surfaces : url ? [{name: '', url}] : undefined;
}

function readyExternalSurfaces(row: Entry) {
  return row.archived ? [] : (externalSurfaces(row) ?? []).filter(surface => {
    const status = surface.status ?? row.status;
    return status.phase === 'ready' || status.phase === 'failed' && status.failure?.step === 'verify';
  });
}

async function unavailableExternalUrls(entries: Entry[]) {
  const urls = [...new Set(entries.flatMap(row => readyExternalSurfaces(row).map(surface => surface.url)))];
  const unavailable = new Set<string>();
  for (let i = 0; i < urls.length; i += EXTERNAL_PROBE_BATCH) {
    await Promise.all(urls.slice(i, i + EXTERNAL_PROBE_BATCH).map(async url => {
      if (await probeLocalPreviewPort(url, EXTERNAL_PROBE_TIMEOUT_MS) === false) unavailable.add(url);
    }));
  }
  return unavailable;
}

function isTransitionalEntry(row: Entry): boolean {
  if (row.archived) return false;
  if (TRANSITIONAL_PHASES.has(row.status.phase)) return true;
  if (row.desired === 'running' && row.status.phase === 'stopped') return true;
  return (row.status.surfaces ?? []).some(s => s.status ? TRANSITIONAL_PHASES.has(s.status.phase) : false);
}

function isIdleStoppableEntry(row: Entry): boolean {
  if (row.archived || row.desired !== 'running' || externalSurfaces(row)) return false;
  if (row.status.phase === 'ready') return true;
  return row.status.phase === 'failed' && Boolean(row.status.failure?.step?.startsWith('verify'));
}

export async function sharedPreviewConfig(ctx:PreviewWorkflowContext,defaults?:SharedPreviewConfig):Promise<SharedPreviewConfig|undefined> {
  const row=await ctx.store.read<{previewDesk?:SharedPreviewConfig}>(noteConfigRef(ctx.note.id));
  const config=row.value.previewDesk??defaults;
  if(!config)return;
  if(!isAbsolute(config.home)||!isAbsolute(config.cli))throw Error('共享预览需要绝对 home 和 cli 路径');
  return config;
}

/** Worka keeps task associations and a UI projection; the shared desk owns
 * registration, runtime facts, processes and restart recovery. */
export class SharedPreviewCoordinator {
  private readonly contexts=new Map<string,{ctx:PreviewWorkflowContext;config:SharedPreviewConfig}>();
  private readonly pending=new Map<string,Promise<void>>();
  private readonly starting=new Map<string,Promise<void>>();
  private readonly services=new Map<string,Service>();
  private readonly synced=new Map<string,Map<string,string>>();
  private readonly transitional=new Map<string,boolean>();
  private readonly activity=new Map<string,{at:number;updatedAt:string}>();
  private readonly now: () => number;
  private readonly idleTimeoutMs: number;
  private readonly activePollMs: number;
  private readonly idlePollMs: number;
  private timer:ReturnType<typeof setTimeout>|undefined;
  private closed=false;
  private paused=false;
  private activeCommands=0;
  constructor(
    private run:PreviewCommandRunner,
    private onError:(error:unknown)=>void=error=>console.error(error),
    options:SharedPreviewOptions={},
  ) {
    this.now=options.now??Date.now;
    this.idleTimeoutMs=options.idleTimeoutMs??DEFAULT_IDLE_TIMEOUT_MS;
    this.activePollMs=options.activePollMs??DEFAULT_ACTIVE_POLL_MS;
    this.idlePollMs=options.idlePollMs??DEFAULT_IDLE_POLL_MS;
    this.schedulePoll();
  }
  pause():void {
    this.paused=true;
    if(this.timer){clearTimeout(this.timer);this.timer=undefined;}
  }
  isIdle():boolean {
    return this.activeCommands===0
      && this.pending.size===0
      && this.starting.size===0
      && ![...this.contexts.keys()].some(id=>!this.synced.has(id)||this.transitional.get(id)===true);
  }
  async parkSnapshot():Promise<{idle:boolean;nextWakeAt:number|null}> {
    return {idle:this.isIdle(),nextWakeAt:null};
  }
  resume():void {
    if(!this.paused)return;
    this.paused=false;
    if(!this.closed)this.schedulePoll();
  }
  private schedulePoll() {
    if(this.closed||this.paused)return;
    if(this.timer)clearTimeout(this.timer);
    const fast=this.contexts.size===0||[...this.contexts.keys()].some(id=>!this.synced.has(id)||this.transitional.get(id)===true);
    const delay=fast?this.activePollMs:this.idlePollMs;
    this.timer=setTimeout(()=>{
      this.timer=undefined;
      if(this.closed||this.paused)return;
      void Promise.all([...this.contexts.values()].map(({ctx,config})=>this.sync(ctx,config).catch(this.onError)))
        .finally(()=>this.schedulePoll());
    },delay);
    this.timer.unref?.();
  }
  private touch(config:SharedPreviewConfig,id:string,updatedAt?:string) {
    const key=`${config.home}:${id}`;
    const prev=this.activity.get(key);
    this.activity.set(key,{at:this.now(),updatedAt:updatedAt??prev?.updatedAt??''});
  }
  private async service(config:SharedPreviewConfig,start=false):Promise<Service> {
    let service:Service;
    try {service=JSON.parse(await readFile(join(config.home,'service.json'),'utf8'));}
    catch(error) {
      if((error as NodeJS.ErrnoException).code!=='ENOENT'||!start)throw error;
      await this.startService(config);return this.service(config);
    }
    const url=new URL(service.url);
    if(url.protocol!=='http:'||url.hostname!=='127.0.0.1'||url.username||url.password||service.home!==config.home)throw Error('共享预览服务不是预期本机目录');
    let health:{app:string;home:string};
    try{health=await fetch(service.url+'/api/health',{signal:AbortSignal.timeout(3000)}).then(r=>r.json()) as typeof health;}
    catch(error){
      if(!start)throw error;
      await this.startService(config);return this.service(config);
    }
    if(health.app!=='preview-desk'||health.home!==config.home)throw Error('共享预览服务身份不匹配');
    this.services.set(config.home,service);
    return service;
  }
  private async startService(config:SharedPreviewConfig) {
    this.services.delete(config.home);
    let task=this.starting.get(config.home);
    if(!task){task=this.run(process.execPath,[config.cli,'start','--no-open'],{cwd:dirname(config.cli),env:{PREVIEW_DESK_HOME:config.home},timeout:15000}).then(()=>undefined);this.starting.set(config.home,task);}
    try{await task;}finally{if(this.starting.get(config.home)===task)this.starting.delete(config.home);}
  }
  private async request<T>(config:SharedPreviewConfig,path:string,input?:unknown):Promise<T> {
    const send=(service:Service)=>fetch(service.url+path,{method:input===undefined?'GET':'POST',headers:{authorization:'Bearer '+service.token,'content-type':'application/json'},
      ...(input===undefined?{}:{body:JSON.stringify(input)}),signal:AbortSignal.timeout(300000)});
    let service=this.services.get(config.home)??await this.service(config,true);
    let response:Response;
    try{response=await send(service);}
    catch{service=await this.service(config,true);response=await send(service);}
    if(response.status===401||response.status===403){service=await this.service(config,true);response=await send(service);}
    const result=await boundedJson(response) as T & {error?:string};
    if(!response.ok)throw Error(result.error??'共享预览请求失败');
    return result;
  }
  private async entries(config:SharedPreviewConfig) {return (await this.request<{entries:Entry[]}>(config,'/api/registry')).entries;}
  private key(row:Entry) {return row.candidate?.key??row.id;}
  private project(row:Entry,offline:readonly string[],prior?:CandidateSpec):CandidateSpec {
    const at=Date.parse(row.updatedAt);
    const surfaces=externalSurfaces(row)??row.status.surfaces??prior?.surfaces?.map(s=>({...s,url:'',status:undefined as RuntimeStatus|undefined}))??[];
    const names=surfaces.length?surfaces.map(s=>s.name):[''];
    const providerPass=digest(JSON.stringify([row.id,row.adapter,row.repos,row.options,row.status])).slice(0,24);
    return {...row.candidate,key:this.key(row),title:row.title,adapter:row.adapter??row.candidate?.adapter,repos:row.repos,options:row.options,featureId:row.featureId,
      receivedAt:row.candidate?.receivedAt??Date.parse(row.createdAt),desired:{'*':row.desired},surfaces,
      status:Object.fromEntries(names.map(name=>{
        const surface=surfaces.find(surface=>surface.name===name);
        const observed=surface?.status??row.status;
        const ownChecks=(observed.checks??[]).filter(c=>!c.surface||c.surface===name);
        const disconnected=offline.includes(name);
        const pass=disconnected?digest(providerPass+':external-url').slice(0,24):providerPass;
        const failure=disconnected?{step:'external-url',message:'外部预览端口不可达'}:observed.failure;
        const previousFailure=prior?.status?.[name]?.pass===pass?prior.status[name]!.failure:undefined;
        const observedAt=disconnected?previousFailure?.at??this.now():at;
        return [name,{phase:disconnected?'failed':observed.phase,
        pass,since:observedAt,updatedAt:observedAt,message:disconnected?undefined:observed.message,url:surface?.url,logDir:row.logDir,
        ...(ownChecks.length?{verified:{ok:ownChecks.every(c=>c.ok),at,checks:ownChecks.map(({surface:_surface,...check})=>check)}}:{}),
        ...(failure?{failure:{...failure,owner:'framework' as const,attempts:1,at:observedAt,...previousFailure}}:{}),
        steps:row.status.steps?.map(s=>({id:s.step,label:s.label,state:s.state as 'running'|'completed'|'failed',detail:s.detail})),
      }];}))};
  }
  private async stopIdleEntries(config:SharedPreviewConfig,entries:Entry[]):Promise<boolean> {
    let stopped=false;
    const now=this.now();
    const seen=new Set<string>();
    for(const row of entries){
      const activityKey=`${config.home}:${row.id}`;
      seen.add(activityKey);
      if(row.archived||row.desired!=='running'){this.activity.delete(activityKey);continue;}
      const prev=this.activity.get(activityKey);
      if(!prev||prev.updatedAt!==row.updatedAt){
        this.activity.set(activityKey,{at:now,updatedAt:row.updatedAt});
        continue;
      }
      if(this.idleTimeoutMs>0&&isIdleStoppableEntry(row)&&now-prev.at>=this.idleTimeoutMs){
        await this.request(config,`/api/previews/${row.id}/stop`,{});
        this.activity.delete(activityKey);
        stopped=true;
      }
    }
    const prefix=`${config.home}:`;
    for(const key of this.activity.keys())if(key.startsWith(prefix)&&!seen.has(key))this.activity.delete(key);
    return stopped;
  }
  async sync(ctx:PreviewWorkflowContext,config:SharedPreviewConfig):Promise<void> {
    if(this.closed)return;
    const prior=this.pending.get(ctx.note.id);if(prior){await prior;return this.sync(ctx,config);}
    const task=(async()=>{
      let entries=await this.entries(config);
      if(await this.stopIdleEntries(config,entries))entries=await this.entries(config);
      if(new Set(entries.map(row=>this.key(row))).size!==entries.length)throw Error('共享预览出现重复候选 key');
      // The registration digest can stay identical across both listener loss and recovery.
      const unavailable=await unavailableExternalUrls(entries);
      const registered = new Set(entries.map(row => this.key(row)));
      const prevSynced = this.synced.get(ctx.note.id);
      const nextSynced = new Map<string,string>();
      for (const row of entries) {
        const key=this.key(row);
        const offline=readyExternalSurfaces(row).filter(surface=>unavailable.has(surface.url)).map(surface=>surface.name);
        const rowDigest=digest(JSON.stringify([row,offline]));
        if(prevSynced?.get(key)===rowDigest){
          nextSynced.set(key,rowDigest);
          continue;
        }
        const before=await ctx.documents.read(db=>readPreview(db,key));
        const previous=before.candidates[0]??before.archivedCandidates?.[0];
        const projected=JSON.parse(JSON.stringify(this.project(row,offline,previous))) as CandidateSpec;
        // An unchanged provider observation creates no invocation or receipt.
        // Explicit commands still retain their own normal command receipts.
        if (isDeepStrictEqual(previous,projected) && Boolean(before.archivedCandidates?.length)===row.archived && (!row.archived||!before.attached.includes(key))) {
          nextSynced.set(key,rowDigest);
          continue;
        }
        await mutatePreview(ctx,key,data=>{
          const current=data.candidates[0]??data.archivedCandidates?.[0];
          const projected=this.project(row,offline,current);
          data.candidates=row.archived?[]:[projected];data.archivedCandidates=row.archived?[projected]:[];
          if(row.archived)data.attached=data.attached.filter(key=>key!==projected.key);
        });
        nextSynced.set(key,rowDigest);
      }
      if(!prevSynced) {
        for (const archived of [false, true]) for await (const candidate of previewCandidates(ctx, archived)) {
          if (registered.has(candidate.key)) continue;
          await mutatePreview(ctx, candidate.key, data => {
            data.candidates = []; data.archivedCandidates = [];
            data.attached = data.attached.filter(key => key !== candidate.key);
          });
        }
      } else {
        for (const oldKey of prevSynced.keys()) {
          if (registered.has(oldKey)) continue;
          await mutatePreview(ctx, oldKey, data => {
            data.candidates = []; data.archivedCandidates = [];
            data.attached = data.attached.filter(key => key !== oldKey);
          });
        }
      }
      this.synced.set(ctx.note.id,nextSynced);
      const nextTransitional=entries.some(isTransitionalEntry);
      const prevTransitional=this.transitional.get(ctx.note.id);
      this.transitional.set(ctx.note.id,nextTransitional);
      if(prevTransitional!==nextTransitional)this.schedulePoll();
    })();
    this.pending.set(ctx.note.id,task);try{await task;}finally{if(this.pending.get(ctx.note.id)===task)this.pending.delete(ctx.note.id);}
  }
  async command(name:string,input:any,ctx:PreviewWorkflowContext,config:SharedPreviewConfig):Promise<any> {
    if(this.closed)throw Error('共享预览接入已关闭');
    this.activeCommands++;
    try {
      const isNewContext=!this.contexts.has(ctx.note.id);
      this.contexts.set(ctx.note.id,{ctx,config});
      if(isNewContext)this.schedulePoll();
      if(name==='refresh'){await this.sync(ctx,config);return {accepted:true};}
      const entries=await this.entries(config);
      const row=entries.find(e=>this.key(e)===input?.key);
      if(name==='receive'&&!input?.operation) {
        const source=input as CandidateSpec;
        validateCandidateIdentity(source);
        if(row?.candidate?.originNoteId&&row.candidate.originNoteId!==source.originNoteId||row?.candidate?.delegationId&&row.candidate.delegationId!==source.delegationId)throw Error('候选 key 已属于不同来源委托');
        if(row&&!row.candidate?.delegationId&&source.delegationId)throw Error('候选 key 已被独立登记占用');
        const id=row?.id??sharedPreviewId(source.key);
        await this.request(config,'/api/register-source',{id,source:{...source,previewNoteId:row?.candidate?.previewNoteId??ctx.note.id}});
        if(source.start===true||row?.desired==='running'){this.touch(config,id);await this.request(config,`/api/previews/${id}/start`,{});}
        await this.sync(ctx,config);return {accepted:true,candidate:{key:source.key},startRequested:source.start===true,started:false};
      }
      if(name==='attach') {
        if(!row)throw Error('预览未登记');
        if(input.attached!==false)this.touch(config,row.id,row.updatedAt);
        this.synced.get(ctx.note.id)?.delete(input.key);
        await mutatePreview(ctx, input.key, data => {
          data.attached = input.attached === false ? data.attached.filter(key => key !== input.key) : [...new Set([...data.attached, input.key])];
        });
        return {key:input.key,attached:input.attached!==false};
      }
      if(name==='archiveByFeature') {
        const matched=entries.filter(e=>e.featureId===input.featureId&&!e.archived);
        for(const e of matched)await this.request(config,`/api/previews/${e.id}/archive`,{});
        await this.sync(ctx,config);return {accepted:true,matched:matched.map(e=>this.key(e)),skipped:[]};
      }
      if(name==='rename') {
        const matches=entries.filter(e=>input.key?this.key(e)===input.key:e.candidate?.originNoteId===input.originNoteId&&e.candidate?.delegationId===input.delegationId).filter(e=>e.title!==input.title);
        for(const e of matches)await this.request(config,`/api/previews/${e.id}/rename`,{title:input.title});
        await this.sync(ctx,config);return {renamed:matches.length};
      }
      if(!row)throw Error('预览未登记：'+input?.key);
      if(name==='receive'&&(row.candidate?.originNoteId!==input.originNoteId||row.candidate?.delegationId!==input.delegationId))throw Error('预览控制来源与候选不匹配');
      const operation=name==='receive'?input.operation:name;
      if(operation==='describe'){this.touch(config,row.id,row.updatedAt);return this.request(config,`/api/previews/${row.id}/diagnostic`);}
      if(operation==='lan'){this.touch(config,row.id,row.updatedAt);return this.request<{url:string}>(config,`/api/previews/${row.id}/lan`,{surface:input.surface});}
      if(operation==='restart'){await this.request(config,`/api/previews/${row.id}/stop`,{});}
      const action=operation==='restart'?'start':operation;
      if(!['start','stop','archive','restore','forget','check','verify'].includes(action))throw Error('未知共享预览操作');
      if(input?.restart&&action==='start')await this.request(config,`/api/previews/${row.id}/stop`,{});
      if(['start','check','verify'].includes(action))this.touch(config,row.id);
      await this.request(config,`/api/previews/${row.id}/${action}`,{});await this.sync(ctx,config);
      if(action==='check'||action==='verify')return {accepted:true};
      if(action==='archive')return {archived:true,key:input.key};
      if(action==='restore')return {restored:true,key:input.key};
      if(action==='forget')return {removed:true};
      return {accepted:true,key:input.key,desired:action==='start'?'running':'stopped'};
    } finally {
      this.activeCommands--;
    }
  }
  async close(){this.closed=true;if(this.timer){clearTimeout(this.timer);this.timer=undefined;}await Promise.allSettled(this.pending.values());this.contexts.clear();this.services.clear();this.synced.clear();this.transitional.clear();}
}

/** The external registry is one JSON response, so cap it before parsing. */
async function boundedJson(response: Response): Promise<unknown> {
  if (!response.body) throw Error('共享预览返回空响应');
  const reader = response.body.getReader(), chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const item = await reader.read(); if (item.done) break;
      size += item.value.byteLength;
      if (size > 8 * 1024 * 1024) {await reader.cancel(); throw Error('共享预览登记超过单次读取预算');}
      chunks.push(item.value);
    }
  } finally {reader.releaseLock();}
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

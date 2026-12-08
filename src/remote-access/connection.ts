import { randomBytes } from 'node:crypto';
import { reportRemoteFailure } from './diagnostics';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { Duplex } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import type { SubprocessHandle, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess';
import { RemoteApi, type RemoteOperations } from './api';
import { RemoteViewAssets } from './view-assets';
import { remotePublicFile } from './public-files';
import type { RemoteAccessAuthority } from './authority';
import { listenRemoteApi, type RemoteIngress } from './listener';
import { RelayEnrollmentError, type RelayEnrollment } from './relay-enrollment';
import { startTunnelProcess, TunnelProcessError, type RemoteSurface, type TunnelProcessOptions } from './tunnel-process';

export interface ConnectionGateway {
  handle:NonNullable<RemoteIngress['node']>;
  upgrade:NonNullable<RemoteIngress['upgrade']>;
  close():void|Promise<void>;
}

export type ConnectionState =
  | {phase:'disconnected' | 'closed'}
  | {phase:'connecting' | 'reconnecting'; attempt:number}
  | {phase:'connected'; origin:string; transport:'udp'|'https'; health?:'checking'}
  | {phase:'failed'; code:string; retryAt?:number};
type Tunnel = Awaited<ReturnType<typeof startTunnelProcess>>;
/** A live route is replaced only after this long without any proof of life. */
const LIVENESS_WINDOW_MS=60_000;
/** Direct peers defer a stale relay restart, never prevent it indefinitely. */
export const DIRECT_RESTART_DEFERRAL_MS=2*60_000;
/** A failed UDP route is skipped on reconnect until this window passes. */
const UDP_RETRY_MS=10*60_000;
/** The public tunnel proxy strips this header; only its private direct bridge sets it. */
export const DIRECT_CARRIER_HEADER='x-worka-carrier';
export interface ConnectionOptions {
  binary:string; directory:string; relayOrigin:string; surface:RemoteSurface;
}
export interface ConnectionPorts {
  authority: Pick<RemoteAccessAuthority,'claimPairing'|'deviceStatus'|'acquire'>;
  operations: RemoteOperations;
  preview?:ConstructorParameters<typeof RemoteApi>[4];
  viewFile?: (noteId:string,path:string)=>Promise<string>;
  publicDirectory?:string;
  gateway?:(origin:string,upstream:string)=>ConnectionGateway;
  enrollment: Pick<RelayEnrollment,'get'|'replaceRejected'>;
  spawn(spec:SubprocessSpawnSpec):Promise<SubprocessHandle>;
  ensureBinary?(signal:AbortSignal):Promise<unknown>;
  /** Transport seams for isolated integration tests; production uses strict TLS. */
  tunnel?: (options:TunnelProcessOptions)=>Promise<Tunnel>;
  probe?: (origin:string,nonce:string,signal:AbortSignal)=>Promise<void>;
  wait?: (milliseconds:number,signal:AbortSignal)=>Promise<void>;
  now?: ()=>number;
}

/** Owns one public surface, including its private listener and tunnel. An
 * online state means a random challenge traversed relay -> TLS -> local gateway,
 * not merely that the child announced a URL. No UI or cloud service owns this. */
export class RemoteConnection {
  private state:ConnectionState={phase:'disconnected'};
  private active?: {controller:AbortController; ready:Promise<ConnectionState>; finished:Promise<void>};
  private disconnectGeneration = 0;
  private closed=false;
  private cleanupFailure?:Error;
  constructor(private readonly options:ConnectionOptions,private readonly ports:ConnectionPorts) {}
  status():ConnectionState {return {...this.state};}
  connect(options:{allowEnrollment?:boolean}={}):Promise<ConnectionState> {
    if(this.closed)return Promise.reject(new Error('远程连接已关闭'));
    if(this.cleanupFailure)return Promise.reject(this.cleanupFailure);
    if (this.active) {
      if (this.active.controller.signal.aborted || this.state.phase === 'failed') {
        const generation = this.disconnectGeneration;
        return this.active.finished.then(() => {
          if (generation !== this.disconnectGeneration) throw new TunnelProcessError('unavailable');
          return this.connect(options);
        });
      }
      return this.state.phase === 'connected' || this.state.phase === 'reconnecting' ? Promise.resolve(this.status()) : this.active.ready;
    }
    const controller=new AbortController();
    const first=Promise.withResolvers<ConnectionState>();
    void first.promise.catch(()=>{});
    const active={controller,ready:first.promise,finished:Promise.resolve()};
    this.active=active;
    active.finished=this.run(controller.signal,first,options.allowEnrollment!==false).finally(()=>{if(this.active===active)this.active=undefined});
    return first.promise;
  }
  async disconnect():Promise<void> {
    this.disconnectGeneration++;
    const active=this.active;
    active?.controller.abort();
    this.state={phase:this.closed?'closed':'disconnected'};
    await active?.finished;
    if(this.cleanupFailure)throw this.cleanupFailure;
  }
  async close():Promise<void> {this.closed=true;await this.disconnect();}

  private wait(milliseconds:number,signal:AbortSignal) {
    return this.ports.wait?.(milliseconds,signal)??delay(milliseconds,undefined,{signal}).then(()=>undefined);
  }
  private async untilDisconnected(tunnel:Tunnel,nonce:string,transport:'udp'|'https',signal:AbortSignal,lastProof:()=>number,hasDirectPeers:()=>boolean):Promise<void> {
    const shutdown=new AbortController();
    const healthSignal=AbortSignal.any([signal,shutdown.signal]);
    const now=this.ports.now??Date.now;
    let lastProbe=now();
    // Keep residential/carrier UDP NAT bindings warm (<20s idle window) so the
    // first mobile request after idle does not stall waiting for re-punching.
    const natKeepalive=transport==='udp'&&!this.ports.probe&&!this.ports.wait
      ?setInterval(()=>{
        if(healthSignal.aborted||now()-Math.max(lastProof(),lastProbe)<14_000)return;
        void probeGateway(tunnel.origin,nonce,healthSignal).then(()=>{lastProbe=now();},()=>{});
      },15_000)
      :undefined;
    natKeepalive?.unref?.();
    const watching=(async()=>{
      let failures=0;
      while(true) {
        // One cheap nonce probe on the existing route, never a second tunnel.
        await this.wait(failures?5_000:30_000,healthSignal);
        healthSignal.throwIfAborted();
        try {
          await (this.ports.probe??probeGateway)(tunnel.origin,nonce,healthSignal);
          healthSignal.throwIfAborted();
          failures=0;lastProbe=now();this.state={phase:'connected',origin:tunnel.origin,transport};
        }catch(error){
          if(healthSignal.aborted)throw error;
          failures++;
          const silentFor=now()-Math.max(lastProof(),lastProbe);
          const stale=failures>=2&&silentFor>=LIVENESS_WINDOW_MS;
          // Peer churn and direct traffic cannot reset this deadline. A working
          // tab gets a short grace, not a veto over other devices' relay recovery.
          if(stale&&(!hasDirectPeers()||silentFor>=LIVENESS_WINDOW_MS+DIRECT_RESTART_DEFERRAL_MS)){
            reportRemoteFailure('health-probe',error,{transport});throw new TunnelProcessError('unavailable');
          }
          this.state={phase:'connected',origin:tunnel.origin,transport,health:'checking'};
        }
      }
    })();
    try {
      await Promise.race([watching,tunnel.done.then(exit=>{throw exit.error??new TunnelProcessError('unavailable')})]);
    }finally{
      clearInterval(natKeepalive);
      shutdown.abort();
      await Promise.allSettled([watching]);
    }
  }

  private async run(signal:AbortSignal,first:ReturnType<typeof Promise.withResolvers<ConnectionState>>,allowEnrollment:boolean):Promise<void> {
    let online=false,renewed=false;
    let api:RemoteApi|undefined, gateway:ConnectionGateway|undefined;
    let listener:Awaited<ReturnType<typeof listenRemoteApi>>|undefined, applicationOrigin:string|undefined;
    const nonce=randomBytes(32).toString('base64url');
    let retryUdpAt=0;
    let proof=0;
    const directPeers=new Set<Duplex>();
    const now=this.ports.now??Date.now;
    let credential:string|undefined,rejectedCredential:string|undefined;
    let stage='prepare-directory',currentTransport:'udp'|'https'|undefined;
    try {
      if (this.ports.ensureBinary) { stage='download'; this.state={phase:'connecting',attempt:1}; await this.ports.ensureBinary(signal); signal.throwIfAborted(); }
      stage='prepare-directory';
      await mkdir(this.options.directory,{recursive:true,mode:0o700});
      let failures=0;
      try {
      while(true) {
        const attempt=failures+1;
        let connectedAt:number|undefined;
        signal.throwIfAborted();
        this.state={phase:online?'reconnecting':'connecting',attempt};
        let tunnel:Tunnel|undefined;
        try {
          stage='read-identity';
          // Renewal runs inside the same retry loop as first enrollment. Keep
          // the rejected identity until a replacement has actually persisted.
          credential=rejectedCredential
            ?await this.ports.enrollment.replaceRejected(rejectedCredential,signal)
            :await this.ports.enrollment.get(signal,{allowIssue:allowEnrollment});
          rejectedCredential=undefined;
          signal.throwIfAborted();
          stage='listen';
          listener??=await listenRemoteApi({
            node:(request,response,signal)=>{
              // Any request the relay delivers proves the public route works.
              if(request.headers[DIRECT_CARRIER_HEADER]!=='direct')proof=now();
              return gateway?.handle(request,response,signal)??Promise.resolve(false);
            },
            ...(this.ports.gateway?{upgrade:async(request,socket,head)=>{
              // A long-lived socket proves the route each time the phone sends on it.
              if(request.headers[DIRECT_CARRIER_HEADER]!=='direct'){proof=now();socket.on('data',()=>{proof=now()})}
              else if(request.url==='/workbench/session'){
                directPeers.add(socket);
                socket.once('close',()=>directPeers.delete(socket));
              }
              try{if(gateway)await gateway.upgrade(request,socket,head);else socket.destroy()}
              catch(error){socket.destroy();throw error}
            }}:{}),
            handle:async request=>{
              if(request.method==='GET' && new URL(request.url).pathname==='/remote/v1/probe'
                && request.headers.get('x-worka-probe')===nonce)
                return Promise.resolve(new Response(nonce,{headers:{'cache-control':'no-store'}}));
              const file=this.ports.publicDirectory?await remotePublicFile(this.ports.publicDirectory,request,this.options.surface==='owner'?'owner':'share'):undefined;
              if(file)return file;
              return api?.handle(request)??Promise.resolve(new Response(null,{status:503}));
            },
            close:async()=>{await gateway?.close();await api?.close()},
          });
          const transports:ReadonlyArray<'udp'|'https'>=now()<retryUdpAt?['https']:['udp','https'];
          for(const transport of transports) {
            signal.throwIfAborted();
            let reached=false,probeStartedAt:number|undefined;
            try {
              stage='tunnel';currentTransport=transport;
              tunnel=await (this.ports.tunnel??(opts=>startTunnelProcess(this.ports.spawn,opts)))({
                ...this.options,credential,upstream:listener.upstream,transport,signal,
              });
              signal.throwIfAborted();
              stage='gateway';
              // A carrier retry keeps the same authenticated application, event
              // channels, view tickets and native image catalog. Only a changed
              // public origin retires them; an explicit disconnect closes all.
              if(applicationOrigin && applicationOrigin!==tunnel.origin) {
                try {
                  try { await gateway?.close(); } finally { await api?.close(); }
                } catch(error) {
                  stage='cleanup';
                  this.cleanupFailure=new Error('远程连接清理未完成，请重新打开 Worka', {cause:error});
                  throw this.cleanupFailure;
                }
                gateway=undefined; api=undefined;
              }
              applicationOrigin=tunnel.origin;
              api??=new RemoteApi(tunnel.origin,this.ports.authority,this.ports.operations,
                this.ports.viewFile?new RemoteViewAssets(this.ports.authority,this.ports.operations,this.ports.viewFile, Date.now, undefined, undefined, undefined,
                  this.ports.publicDirectory ? resolve(this.ports.publicDirectory, '..') : undefined):undefined,this.ports.preview);
              gateway??=this.ports.gateway?.(tunnel.origin,listener.upstream);
              listener.activate(tunnel.origin);
              stage='probe';probeStartedAt=(this.ports.now??Date.now)();
              await (this.ports.probe??probeGateway)(tunnel.origin,nonce,signal);
              signal.throwIfAborted();
              reached=true;
              this.state={phase:'connected',origin:tunnel.origin,transport};
              online=true;connectedAt=(this.ports.now??Date.now)();first.resolve(this.status());
              stage='live';
              proof=connectedAt!;
              await this.untilDisconnected(tunnel,nonce,transport,signal,()=>proof,()=>directPeers.size>0);
              throw new TunnelProcessError('unavailable');
            } catch(error) {
              if(!signal.aborted && !reached && stage==='probe')reportRemoteFailure(stage,error,{
                transport,attempt,elapsedMs:(this.ports.now??Date.now)()-probeStartedAt!,
              });
              const carrierFailed=stage==='probe'||stage==='live'||stage==='tunnel'&&error instanceof TunnelProcessError;
              if(transport==='https' || signal.aborted || !carrierFailed
                || error instanceof TunnelProcessError && error.code!=='unavailable')throw error;
              // Keep the fallback choice even if its first public probe fails.
              retryUdpAt=now()+UDP_RETRY_MS;
              if(reached)throw error;
              await tunnel?.stop();tunnel=undefined;
            }
          }
        } catch(error) {
          if(signal.aborted||this.cleanupFailure)throw error;
          // A temporary startup outage must not permanently disable a saved
          // connection either. Bound retry frequency, including before first readiness.
          if(connectedAt!==undefined&&(this.ports.now??Date.now)()-connectedAt>=60_000)failures=0;
          failures=Math.min(failures+1,6);
          this.state={phase:online?'reconnecting':'connecting',attempt:failures+1};
          // Rate limits are surfaced immediately with retryAt. Do not keep the
          // settings' connect action pending for an arbitrarily long Retry-After.
          const enrollmentRetry=error instanceof RelayEnrollmentError&&error.code==='unavailable';
          const recoverable=enrollmentRetry||error instanceof TunnelProcessError && error.code==='unavailable' || stage==='probe' || stage==='live';
          if(allowEnrollment && error instanceof TunnelProcessError && error.code==='rejected' && credential && !renewed && failures<3) {
            renewed=true;
            rejectedCredential=credential;
          } else if(failures>=3 && !recoverable
            || error instanceof RelayEnrollmentError&&!enrollmentRetry
            || error instanceof TunnelProcessError && ['rate-limited','rejected','invalid-protocol'].includes(error.code)) throw error;
        } finally {
          // Do not replace a process whose shutdown is unconfirmed. The
          // authenticated application outlives this single network carrier.
          try { await tunnel?.stop(); }
          catch(error) {
            stage='cleanup';
            this.cleanupFailure=new Error('远程连接清理未完成，请重新打开 Worka', {cause:error});
            throw this.cleanupFailure;
          }
        }
        await this.wait(Math.min(30_000,1000*2**(failures-1)),signal);
      }
      } finally {
        try {
          try { await gateway?.close(); }
          finally { try { await api?.close(); } finally { await listener?.close(); } }
        } catch(error) {
          stage='cleanup';
          this.cleanupFailure=new Error('远程连接清理未完成，请重新打开 Worka', {cause:error});
          throw this.cleanupFailure;
        }
      }
    } catch(error) {
      if(signal.aborted) {
        this.state={phase:this.closed?'closed':'disconnected'};
        first.reject(new TunnelProcessError('unavailable'));
      } else {
        reportRemoteFailure(stage,error,{transport:currentTransport});
        this.state={phase:'failed',code:error instanceof TunnelProcessError||error instanceof RelayEnrollmentError?error.code:'unavailable',
          ...(error instanceof RelayEnrollmentError&&error.retryAt?{retryAt:error.retryAt}:{})};
        first.reject(stage==='download' && error instanceof Error ? error : error instanceof TunnelProcessError||error instanceof RelayEnrollmentError?error:new TunnelProcessError('unavailable'));
      }
    }
  }
}

async function probeGateway(origin:string,nonce:string,signal:AbortSignal):Promise<void> {
  const response=await fetch(`${origin}/remote/v1/probe`,{redirect:'error',credentials:'omit',cache:'no-store',
    headers:{'x-worka-probe':nonce},signal:AbortSignal.any([signal,AbortSignal.timeout(10_000)])});
  const reader=response.body?.getReader();
  if(!reader)throw new TunnelProcessError('unavailable');
  try {
    let text='';
    while(true){const next=await reader.read();if(next.done)break;text+=new TextDecoder().decode(next.value);if(text.length>128)throw new TunnelProcessError('unavailable')}
    if(!response.ok||text!==nonce)throw new TunnelProcessError('unavailable');
  }finally{await reader.cancel();reader.releaseLock()}
}

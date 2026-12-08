import {randomBytes} from 'node:crypto';
import {resolve} from 'node:path';
import type {SubprocessHandle,SubprocessSpawnSpec} from '@deepseek-ai/dsh-subprocess';
import {NOTE_SNAPSHOT_ASSET} from '../dom-snapshot-contract';
import {WorkbenchHttp,type HttpService} from '../http';
import type {CoreStore} from '../core/store';
import type {ThemeCatalog} from '@dsh-workbench/runtime/internal';
import {RemoteAccessError,type RemotePrincipal} from '../../sdk/remote-access/src';
import {WORKA_CLOUD_PORTAL} from '../worka-source-contract';
import {OwnerGateway,type OwnerCloudEntry,type OwnerPreviewResolver} from './owner-gateway';
import {NativeOwnerProxy} from './native-proxy';
import {RemoteViewAssets} from './view-assets';
import type {RemoteAccessAuthority} from './authority';
import {NativeMobileGateway} from '../mobile-access/gateway';
import type {RpcOutput} from '../protocol';
import {OwnerPreviewAssets} from './preview-assets';
import type {PreviewManager} from '../preview';
import type {ManagedPreviewTarget} from '../preview/managed-target';
import type {OwnerPeerConfig} from './owner-peer';
import {pendingSystemNotifications} from '../desktop-notifications';
import {ownerConversationPorts} from '../mobile-access/owner-desktops';
import {ownerWidgetPorts} from '../mobile-access/owner-widget';
import {PreviewConnections} from './preview-connections';
import {previewTransport} from './preview-transport';
import {parseOwnerLocalTarget,probeLocalTarget,type LocalTargetGuard} from './local-target';

export interface OwnerPreviewTunnelConfig {
  binary:string;
  directory:string;
  relayOrigin:string;
  spawn(spec:SubprocessSpawnSpec):Promise<SubprocessHandle>;
  ensureBinary?(signal:AbortSignal):Promise<unknown>;
}

/** Dedicated Workbench HTTP instance: its bootstrap token is useful only behind
 * this device gate and is unrelated to the local host's Workbench credential. */
export function createOwnerGateway(ports:{origin:string;instanceId:string;authority:Pick<RemoteAccessAuthority,'acquire'|'withOwner'|'withOwnerIdentity'>;
  peer?:{upstream:string;config?:OwnerPeerConfig};
  cloud?:OwnerCloudEntry;
  tunnel?:OwnerPreviewTunnelConfig;
  onClose?:()=>void;
  nativeMobile?:import('../mobile-access/registry').NativeMobileRegistry;media?:WorkbenchHttp['media'];service:HttpService;core:Pick<CoreStore,'getNote'> & Partial<Pick<CoreStore,'getLayout'|'readRecord'|'queryRecords'|'getSession'|'listNotificationMetadataPage'|'subscribe'>>;assets:string;nativeOrigin:string;authenticatedUrl:()=>string;themes?:()=>ThemeCatalog;preview?:OwnerPreviewResolver;
  previews?:Pick<PreviewManager,'list'|'isLive'|'watch'>}){
  const checkControl=(method:string,input:Record<string,unknown>)=>{
    // WorkbenchDispatch accepts both extension.invoke and extension.method.
    // Gate both spellings before service admission, never by audit device ID.
    if (method.startsWith('remote-access.') || method.startsWith('remoteAccess.')
      || method==='extension.invoke' && input.extension==='remote-access' && input.method!=='status')
      throw new RemoteAccessError('forbidden','请在主人电脑上管理设备授权和连接服务');
  };
  const service:HttpService={core:ports.core,resources:ports.service.resources,workspaceRoot:ports.service.workspaceRoot,dataRoot:ports.service.dataRoot,
    requireEngine:ports.service.requireEngine?.bind(ports.service),
    exportUsageHistory:ports.service.exportUsageHistory?.bind(ports.service),recordUsageEvent:ports.service.recordUsageEvent?.bind(ports.service),recordPerfJank:ports.service.recordPerfJank?.bind(ports.service),
    desktopTemplates:ports.service.desktopTemplates,sessionView:ports.service.sessionView?.bind(ports.service),
    referenceImages:ports.service.referenceImages,components:ports.service.components,viewAsset:(...args)=>ports.service.viewAsset(...args),
    dispatch:async(method,input,...args)=>{checkControl(method,input);return ports.service.dispatch(method,input,...args)},
    dispatchCommitted:ports.service.dispatchCommitted?async(method,input,signal,caller)=>{checkControl(method,input);return ports.service.dispatchCommitted!(method,input,signal,caller)}:undefined,
  };
  const workbench=new WorkbenchHttp(service,ports.assets,randomBytes(32).toString('hex'),undefined,()=>ports.origin+'/',[new URL(ports.origin).host]);
  workbench.ownerInstanceId=ports.instanceId;
  workbench.source=ports.cloud
    ? {
        version:1,
        id:ports.cloud.workspaceId?`cloud-${ports.cloud.workspaceId}`:`remote-${ports.instanceId}`,
        name:'云端',
        kind:'cloud',
        ...(ports.cloud.workspaceId&&ports.cloud.portalOrigin===WORKA_CLOUD_PORTAL
          ? {cloudEntryUrl:`${WORKA_CLOUD_PORTAL}/enter?workspace=${ports.cloud.workspaceId}`}
          : {}),
      }
    : {version:1,id:`remote-${ports.instanceId}`,name:'我的电脑',kind:'remote'};
  workbench.remoteOwner=true;workbench.sessionUpgrades=true;workbench.themes=ports.themes;workbench.media=ports.media;
  const viewOrigin=()=>{
    try{const u=new URL(ports.nativeOrigin);return u.hostname==='127.0.0.1'?`http://localhost:${u.port}`:u.origin;}
    catch{return undefined;}
  };
  workbench.viewOrigin=viewOrigin;
  const peer=ports.peer?.config;
  workbench.remotePeer=peer;
  const native=new NativeOwnerProxy(ports.nativeOrigin,ports.authenticatedUrl);
  const localGuard:LocalTargetGuard={
    deniedOrigins:()=>[ports.nativeOrigin,...(ports.peer?.upstream?[ports.peer.upstream]:[])],
  };
  const verifyActiveOwnerNote=async(noteId:string,signal:AbortSignal)=>{
    const note=(await ports.core.getNote(noteId))?.value;
    signal.throwIfAborted();
    if(!note||(note.id&&note.id!==noteId)||note.archived||!note.codeVersion)throw new RemoteAccessError('not-found','便笺已不可用');
    return note;
  };
  let previewPool:PreviewConnections|undefined;
  let tunnelPreviewResolver:OwnerPreviewResolver|undefined;
  if(ports.tunnel&&!ports.preview){
    const watch=(listener:()=>void)=>{
      const unwatchPreviews=ports.previews?.watch(listener)??(()=>{});
      const unwatchNotes=ports.core.subscribe?ports.core.subscribe(event=>{if(event.changes.some(change=>change.table==='notes'))listener()}):()=>{};
      return()=>{unwatchPreviews();unwatchNotes()};
    };
    const validate=async(noteId:string,target:ManagedPreviewTarget,principal:RemotePrincipal,signal:AbortSignal)=>{
      signal.throwIfAborted();
      if(principal.kind!=='owner-device')throw new RemoteAccessError('forbidden','需要主人设备授权');
      await verifyActiveOwnerNote(noteId,signal);
      if(!target.alive())throw new RemoteAccessError('closed','预览已停止');
    };
    previewPool=new PreviewConnections({
      authority:ports.authority,validate,watch,
      create:previewTransport({...ports.tunnel,localProxy:localGuard},{authority:ports.authority,validate,watch,spawn:ports.tunnel.spawn,ensureBinary:ports.tunnel.ensureBinary}),
    });
    tunnelPreviewResolver=async(bearer,noteId,raw,signal)=>{
      const selected=parseOwnerLocalTarget(raw,localGuard);
      await verifyActiveOwnerNote(noteId,signal);
      const rows=ports.previews?await ports.previews.list():[];
      signal.throwIfAborted();
      const row=rows.find(item=>{
        if(item.value.noteId!==noteId||!ports.previews!.isLive(item.value.key,item.value.executionId))return false;
        try{return new URL(item.value.url).origin===selected.origin}catch{return false}
      });
      if(!row)await probeLocalTarget(selected,signal);
      const target:ManagedPreviewTarget=row
        ? {key:row.value.key,executionId:row.value.executionId,upstream:new URL(selected.origin),path:selected.pathname+selected.search+selected.hash,alive:()=>ports.previews!.isLive(row.value.key,row.value.executionId)}
        : {key:`local:${selected.origin}`,executionId:`dynamic:${selected.origin}`,upstream:new URL(selected.origin),path:selected.pathname+selected.search+selected.hash,alive:()=>true};
      return previewPool!.open(noteId,target,bearer,signal);
    };
  }
  const previews=tunnelPreviewResolver?undefined:new OwnerPreviewAssets(ports.origin,ports.authority,ports.previews,Date.now,ports.core,localGuard);
  const views=new RemoteViewAssets(ports.authority,{execute:async(operation,context)=>{
    if(context.principal.kind!=='owner-device'||operation.kind!=='note')throw new RemoteAccessError('forbidden','需要主人设备授权');
    const note=(await ports.core.getNote(operation.noteId))?.value;
    if(!note||note.archived||!note.codeVersion||!note.activeDirectory)throw new RemoteAccessError('not-found','便笺视图尚不可用');
    context.signal.throwIfAborted();return {id:note.id};
  }},(id,path)=>ports.service.viewAsset(id,path),Date.now,async(id,path)=>{
    if(!ports.service.components)throw new RemoteAccessError('not-found','组件不可用');
    return ports.service.components.asset(id,path);
  },resolve(ports.assets,NOTE_SNAPSHOT_ASSET),ports.media,ports.assets,localGuard);
  const mobile=new NativeMobileGateway(ports.origin,ports.authority,{
    instanceId:ports.instanceId,
    ...ownerConversationPorts(service),
    ...ownerWidgetPorts(service, { viewOrigin, themes: ports.themes }),
    // These are the ordinary typed desktop RPCs, not a second data store.
    list:async signal=>await service.dispatch('desktop.list',{}, {kind:'user'},signal) as RpcOutput<'desktop.list'>,
    create:async(name,signal)=>await service.dispatch('desktop.create',{name},{kind:'user'},signal) as RpcOutput<'desktop.create'>,
    notifications:async signal=>ports.core.listNotificationMetadataPage && ports.core.readRecord && ports.core.getSession
      ? pendingSystemNotifications({
          getNote:ports.core.getNote.bind(ports.core),
          getSession:ports.core.getSession.bind(ports.core),
          listNotificationMetadataPage:ports.core.listNotificationMetadataPage.bind(ports.core),
          readRecord:ports.core.readRecord.bind(ports.core),
        },signal)
      : [],
  },Date.now,ports.nativeMobile);
  return new OwnerGateway(ports.origin,ports.authority,{
    handle:async(request,response,signal,principal,issueView)=>{
      const path=new URL(request.url??'/',ports.origin).pathname;
      if(path==='/workbench'||path.startsWith('/workbench/')){
        // The gate has already authenticated this device and checked Origin.
        // Translate to the current private instance credential so tunnel restarts
        // do not invalidate an open browser's old Workbench bootstrap token.
        request.headers['x-workbench-token']=workbench.token;
        request.headers.cookie=`workbench_session=${workbench.token}`;
        await workbench.handle(request,response,principal?.kind==='owner-device'?{
          sourceId:workbench.source!.id,instanceId:ports.instanceId,
          accountId:principal.workspaceId,deviceId:principal.deviceId,
        }:undefined, { signal, issueView });
      }
      else if(path.startsWith('/remote/')||path.startsWith('/share/'))response.writeHead(404).end();
      else await native.handle(request,response,signal);
    },
    upgrade:async(request,socket,head,signal)=>{
      if(new URL(request.url??'/',ports.origin).pathname==='/workbench/session'){
        // Same credential translation as HTTP: the gate already admitted this device.
        request.headers.cookie=`workbench_session=${workbench.token}`;
        workbench.upgrade(request,socket,head);return;
      }
      return native.upgrade(request,socket,head,signal);
    },
    close:async()=>{ports.onClose?.();workbench.close();native.close();await previewPool?.close()},
  },views,ports.preview??tunnelPreviewResolver??(previews?((...args)=>previews.issue(...args)):undefined),mobile,previews,peer,ports.cloud);
}

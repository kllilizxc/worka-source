import { LoaderCircle } from "lucide-react";
import { Button } from "@realiz3r/worka-ui";
import {handleSharedResource,sharedResourceSnapshot} from './shared-resource';
import {ContextDraft} from './ContextDraft';
import {enterSharedNote} from './share-entry';
import {useEffect,useRef,useState} from 'react';
import {createRoot} from 'react-dom/client';
import {createParentRuntimeBridge,type ParentRuntimeBridge,type MessageEndpoint} from '../runtime/iframe-bridge';
import {IFRAME_BRIDGE_VERSION} from '../../sdk/runtime/src/bridge';
import {applyTheme,type Theme} from '../../sdk/runtime/src/theme';
import light from '../../design/themes/light/theme.json';
import dark from '../../design/themes/dark/theme.json';
import type {RemoteJson,RemoteOperation,RemotePreviewSelection} from '../../sdk/remote-access/src';
import '../web/generated.css';
import './style.css';

type Note={stateResources?:string[];previews?:Array<{key:string;title:string;sourceEntry?:string;url?:string}>;id:string;title:string;purpose:string;state:RemoteJson;stateRevision:string|null;codeVersion:string|null;
  icon:import('../../sdk/runtime/src/note-metadata').NoteIcon|null;view:{kind:string;noteVersion:string};permissions:{actions:string[];context:boolean;previews:boolean}};
function sharedAccess(note:Note){return {kind:'shared' as const,actions:note.permissions.actions,previews:note.permissions.previews,previewLinks:(note.previews??[]).flatMap(item=>item.sourceEntry&&item.url?[{sourceEntry:item.sourceEntry,key:item.key,url:item.url}]:[])}}
type PendingWrite=Extract<RemoteOperation,{kind:'action'}>;
const {noteId,storageKey,bearer}=enterSharedNote(window);
class AccessFailure extends Error{constructor(readonly code:string,message:string){super(message)}}
async function operation<T>(op:RemoteOperation,signal?:AbortSignal):Promise<T>{
  const response=await fetch('/remote/v1/operation',{method:'POST',credentials:'omit',headers:{'content-type':'application/json','x-worka-remote-protocol':'1',authorization:'Bearer '+bearer},body:JSON.stringify(op),signal});
  const result=await response.json();if(!result.ok)throw new AccessFailure(result.error.code,result.error.message);return result.data;
}
function App(){
  const [note,setNote]=useState<Note>(),[source,setSource]=useState(''),[notice,setNotice]=useState(''),[denied,setDenied]=useState(false);
  const deniedRef=useRef(false);
  function deny(message:string){
    if(deniedRef.current)return;
    deniedRef.current=true;current.current=undefined;subscriptions.current.clear();retentions.current.clear();previewLinks.current.clear();
    bridge.current?.close();setDenied(true);setNote(undefined);setSource('');setNotice(message);
  }
  async function request<T>(op:RemoteOperation,signal?:AbortSignal):Promise<T>{
    if(deniedRef.current)throw new AccessFailure('forbidden','共享已失效');
    try{
      const result=await operation<T>(op,signal);
      if(deniedRef.current)throw new AccessFailure('forbidden','共享已失效');
      return result;
    }catch(error){
      if(error instanceof AccessFailure&&['unauthorized','expired'].includes(error.code))deny(error.message);
      throw error;
    }
  }
  const [pending,setPending]=useState<PendingWrite|undefined>(()=>{try{return JSON.parse(sessionStorage.getItem(storageKey+':draft')??'null')??undefined}catch{return undefined}});
  const pendingRef=useRef(pending),saving=useRef(false);
  const [openingPreview,setOpeningPreview]=useState<string>();
  const previewLinks=useRef(new Map<string,{selection:RemotePreviewSelection;expiresAt:number}>());
  async function resolvePreview(selection:RemotePreviewSelection){
    const result=await request<{url:string;expiresAt:number}>({kind:'preview',noteId,...selection});const url=new URL(result.url);
    if(url.protocol!=='https:'||url.username||url.password||url.pathname!=='/_worka/enter'||!url.hash)throw Error('预览地址无效');
    for(const [key,value]of previewLinks.current)if(value.expiresAt<=Date.now())previewLinks.current.delete(key);
    if(previewLinks.current.size>=128)previewLinks.current.delete(previewLinks.current.keys().next().value!);
    previewLinks.current.set(url.href,{selection,expiresAt:result.expiresAt});return url.href;
  }
  async function openPreview(selection:RemotePreviewSelection){
    const popup=window.open('about:blank','_blank');
    if(!popup)throw Error('请允许打开新窗口后重试。');
    popup.opener=null;setOpeningPreview('key' in selection?selection.key:selection.url);
    try{popup.location.replace(await resolvePreview(selection))}
    catch(error){popup.close();throw error}finally{setOpeningPreview(undefined)}
  }
  const [writeError,setWriteError]=useState(''),[busy,setBusy]=useState(false);
  function remember(value:PendingWrite|undefined){pendingRef.current=value;setPending(value);try{if(value)sessionStorage.setItem(storageKey+':draft',JSON.stringify(value));else sessionStorage.removeItem(storageKey+':draft')}catch{}}
  async function save(value:PendingWrite){
    if(saving.current)throw Error('正在保存，请稍候');
    saving.current=true;setBusy(true);remember(value);setWriteError('');
    try{
      const next=await request<Note>(value);
      current.current=next;setNote(next);version.current++;publish();remember(undefined);
      return {value:next.state,revision:next.stateRevision!};
    }catch(error){setWriteError(error instanceof AccessFailure?error.message:'未确认保存结果，修改已保留。连接恢复后可重试同一请求。');throw error}
    finally{saving.current=false;setBusy(false)}
  }
  const [isDark,setDark]=useState(()=>matchMedia('(prefers-color-scheme: dark)').matches);
  const frame=useRef<HTMLIFrameElement>(null),bridge=useRef<ParentRuntimeBridge|undefined>(undefined);
  const current=useRef<Note|undefined>(undefined),subscriptions=useRef(new Map<string,RemoteJson>()),retentions=useRef(new Map<string,string>());
  const token=useRef(crypto.randomUUID()),epoch=useRef(crypto.randomUUID()),version=useRef(0);
  const theme=(isDark?dark:light) as Theme;
  function snapshot(resource:unknown){return sharedResourceSnapshot(noteId,current.current,resource,epoch.current,version.current)}
  function publish(){for(const [id,resource]of subscriptions.current)bridge.current?.publishResource(id,snapshot(resource))}
  useEffect(()=>{
    if(deniedRef.current)return;
    const controller=new AbortController();let timer:ReturnType<typeof setTimeout>,failures=0,closed=false;
    async function refresh(){
      try{
        if(!bearer)throw new AccessFailure('unauthorized','链接缺少访问凭证，请向主人获取完整链接');
        const next=await request<Note>({kind:'note',noteId},controller.signal);
        if(closed)return;
        if(current.current?.view.noteVersion&&current.current.view.noteVersion!==next.view.noteVersion)throw new AccessFailure('forbidden','共享视图已变化，请重新打开');
        if(current.current?.stateRevision!==next.stateRevision){version.current++;current.current=next;publish()}
        current.current=next;setNote(next);setNotice('');failures=0;
        if(!source){
          const asset=await request<{url:string;expiresAt:number}>({kind:'view',noteId},controller.signal);
          if(closed)return;
          const url=new URL(asset.url,location.origin);url.searchParams.set('mode','expanded');url.searchParams.set('token',token.current);url.searchParams.set('origin',location.origin);
          setSource(url.href);
        }
      }catch(error){
        if(closed)return;
        if(error instanceof AccessFailure&&['unauthorized','forbidden','expired','not-found'].includes(error.code)){
          deny(error.message);return;
        }
        failures++;setNotice('暂时无法连接，正在重试。已显示内容可能不是最新状态。');
      }
      if(!closed&&!deniedRef.current)timer=setTimeout(refresh,Math.min(15000,1000*2**failures));
    }
    void refresh();return()=>{closed=true;controller.abort();clearTimeout(timer)};
  },[source]);
  useEffect(()=>{applyTheme(theme);frame.current?.contentWindow?.postMessage({bridge:'dsh-workbench-parent',version:IFRAME_BRIDGE_VERSION,kind:'theme',token:token.current,theme},'*')},[isDark,source]);
  useEffect(()=>()=>{bridge.current?.close();subscriptions.current.clear();retentions.current.clear();},[]);
  useEffect(()=>{if(note)bridge.current?.init({noteId,mode:'expanded',metadata:{access:sharedAccess(note),name:note.title,...(note.icon?{icon:note.icon}:{})}})},[note?.title,JSON.stringify(note?.icon),JSON.stringify(note?.permissions),JSON.stringify(note?.previews)]);
  useEffect(()=>{
    const element=frame.current;if(!element)return;
    const observer=new ResizeObserver(()=>element.contentWindow?.postMessage({bridge:'dsh-workbench-parent',version:IFRAME_BRIDGE_VERSION,kind:'layout',token:token.current,layout:{width:element.clientWidth,maxHeight:element.clientHeight}},'*'));
    observer.observe(element);return()=>observer.disconnect();
  },[source]);
  function initialize(){
    const child=frame.current?.contentWindow;if(!child||!current.current)return;
    bridge.current?.close();subscriptions.current.clear();retentions.current.clear();
    bridge.current=createParentRuntimeBridge({parent:window as unknown as MessageEndpoint,frame:child as unknown as MessageEndpoint,frameSource:child,token:token.current,
      handleRequest:async(method,params):Promise<RemoteJson>=>{
        if(deniedRef.current)throw Error('共享已失效');
        const input=params as any;
        const owner=bridge.current;
        const resource=handleSharedResource(method,input,{subscriptions:subscriptions.current,retentions:retentions.current,snapshot,
          publish:(id,value)=>{if(bridge.current===owner)owner?.publishResource(id,value)}});
        if(resource!==undefined)return resource;
        if(method==='store.update'){
          const ref=typeof input?.ref==='string'?input.ref:input?.ref?.id;
          if(ref!==`${noteId}:state`||!current.current?.permissions.actions.includes('state.patch'))throw Error('主人尚未允许编辑此便笺');
          if(pendingRef.current)throw Error('请先处理上次未确认的修改');
          if(!input.request||typeof input.request.baseRevision!=='string'||!input.request.patch||Object.hasOwn(input.request,'value'))throw Error('共享编辑仅支持字段补丁');
          return save({kind:'action',noteId,name:'state.patch',requestId:crypto.randomUUID(),input:{baseRevision:input.request.baseRevision,patch:input.request.patch}});
        }
        if(method==='ui.resolvePreviewUrl'&&typeof input?.url==='string')return resolvePreview({url:input.url});
        if(method==='ui.openExternal'&&typeof input?.url==='string'){
          const previous=previewLinks.current.get(input.url);
          await openPreview(previous?.selection??{url:input.url});return {accepted:true};
        }
        if(method==='activity.get')return {status:'idle'};
        if(method==='ui.copyText'&&typeof input?.text==='string'){await navigator.clipboard.writeText(input.text);return {accepted:true}}
        if(method==='ui.setCompactSurface')return {accepted:false};
        // Shared viewers keep no per-viewer memory on the owner's note.
        if(method==='ui.viewStateGet')return null;
        if(method==='ui.viewStateSet')return {accepted:false};
        throw Error('此操作尚未获得共享授权');
      }});
    bridge.current.init({noteId,mode:'expanded',stateRef:`${noteId}:state`,data:current.current.state,metadata:{access:sharedAccess(current.current),name:current.current.title,...(current.current.icon?{icon:current.current.icon}:{})}});
    child.postMessage({bridge:'dsh-workbench-parent',version:IFRAME_BRIDGE_VERSION,kind:'theme',token:token.current,theme},'*');
    child.postMessage({bridge:'dsh-workbench-parent',version:IFRAME_BRIDGE_VERSION,kind:'layout',token:token.current,layout:{width:frame.current!.clientWidth,maxHeight:frame.current!.clientHeight}},'*');
  }
  return <main className="remote-share"><header className="remote-share-header"><div><span className="remote-share-brand">Worka · 共享便笺</span><h1>{note?.title??'共享便笺'}</h1></div><Button variant="ghost" onClick={()=>setDark(!isDark)} aria-label={isDark?'切换浅色主题':'切换深色主题'}>{isDark?'浅色':'深色'}</Button></header>
    {notice&&<div role={denied?'alert':'status'} className="remote-share-notice">{notice}</div>}
    {note&&!note.permissions.actions.includes('state.patch')&&<div className="remote-share-access">只读共享</div>}
    {!denied&&!!note?.previews?.length&&<div className="remote-share-previews overflow-auto"><nav className="remote-share-draft-actions" aria-label="关联预览">{note.previews.map(preview=><Button key={preview.key} size="sm" variant="ghost" disabled={!!openingPreview} onClick={()=>{void openPreview({key:preview.key}).catch(error=>setNotice(error instanceof Error?error.message:'预览未能打开'))}}>{openingPreview===preview.key?'正在打开…':preview.title}</Button>)}</nav></div>}
    {pending&&<div className="remote-share-notice" role="status"><span>{busy?'正在保存修改…':writeError||'有一份待确认的修改。请先核对当前内容，再重试或放弃。'}</span><div className="remote-share-draft-actions"><Button size="sm" disabled={busy||denied} onClick={()=>{void save(pending).catch(()=>{})}}>重试保存</Button><Button size="sm" variant="ghost" onClick={()=>{void navigator.clipboard.writeText(JSON.stringify(pending.input,null,2)).catch(()=>setWriteError('复制失败，请保留此页面后重试。'))}}>复制修改</Button><Button size="sm" variant="ghost" disabled={busy} onClick={()=>{remember(undefined);setWriteError('')}}>放弃修改</Button></div></div>}
    {!source&&!notice&&<div className="remote-share-loading"><LoaderCircle size={16} className="animate-spin" /><span>正在连接便笺…</span></div>}
    {source&&!denied&&<div className="remote-view"><iframe ref={frame} title={note?.title??'共享便笺内容'} src={source} sandbox="allow-scripts allow-forms" referrerPolicy="no-referrer" onLoad={initialize}/></div>}
    {note?.permissions.context&&!denied&&<ContextDraft frame={frame} token={token.current} noteId={noteId} stateRevision={note.stateRevision} storageKey={storageKey+':context'} submit={request}/>}
  </main>;
}
createRoot(document.getElementById('root')!).render(<App/>);

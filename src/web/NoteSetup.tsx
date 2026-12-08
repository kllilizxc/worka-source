import { LoaderCircle } from "lucide-react";
import { Button } from '@realiz3r/worka-ui/components/ui/button';
import { ui } from './ui-copy';
import { useHostLocale } from './locales';
import { useWorkbenchClient } from './connection-context';
import {useCallback, useContext, useEffect, useRef, useState} from 'react';
import {AlertCircle, GitBranch} from 'lucide-react';
import {StatusBadge} from './PanelChrome';
import type {NoteReadiness} from '@dsh-workbench/runtime/internal';
import {ResourceClientContext} from './runtime-contexts';
import {errorMessage} from './view-model';
import {initializationAction,initializationLabel,initializationState,needsNoteSetup} from './note-initialization-state';

export function useNoteSetup(noteId:string) {
  useHostLocale();
  const host=useContext(ResourceClientContext);
  const [state,setState]=useState<{host:typeof host;noteId:string;value?:NoteReadiness;error?:string}>({host,noteId});
  useEffect(()=>{
    if(!host)return;
    const resource=host.get<NoteReadiness>('note.readiness',{noteId});
    return resource.subscribe(()=>{const next=resource.get();setState({host,noteId,value:next.value,error:next.error?errorMessage(next.error):undefined});});
  },[host,noteId]);
  const refresh=useCallback(async()=>{await host?.get<NoteReadiness>('note.readiness',{noteId}).read(true);},[host,noteId]);
  return {...(state.host===host&&state.noteId===noteId?state:{host,noteId}),refresh};
}

export function useInitializationConversation(noteId:string,onOpenSession:(id:string)=>void|Promise<void>) {
  const client=useWorkbenchClient();
  const host=useContext(ResourceClientContext);
  const owner=JSON.stringify([client.transport.connectionId,client.transport.profileKey,noteId]);
  const current=useRef(owner);current.current=owner;
  const mounted=useRef(true);
  useEffect(()=>{mounted.current=true;return()=>{mounted.current=false;};},[]);
  const [busy,setBusy]=useState(false),[failure,setFailure]=useState('');
  useEffect(()=>{setBusy(false);setFailure('');},[owner]);
  const request=useRef<{owner:string;id:string}|undefined>(undefined);
  const open=async(repair=false)=>{
    if(busy)return;
    setBusy(true);setFailure('');
    if(request.current?.owner!==owner)request.current={owner,id:crypto.randomUUID()};
    try {
      // The host reuses a sent request and recovers an unsent one with its durable ID.
      const target=await client.rpc('note.initialization.start',{noteId,requestId:request.current.id,...(repair?{repair:true}:{})});
      if(mounted.current&&current.current===owner){
        request.current=undefined;
        if(target.sessionId)await onOpenSession(target.sessionId);
        else await host?.get<NoteReadiness>('note.readiness',{noteId}).read(true);
      }
    }catch(cause){if(mounted.current&&current.current===owner)setFailure(errorMessage(cause));}
    finally{if(mounted.current&&current.current===owner)setBusy(false);}
  };
  return {open,busy,failure};
}

export function NoteSetup({noteId,onOpenSession,onOpenContent,onManage}: {
  noteId:string;onOpenSession:(id:string)=>void|Promise<void>;onOpenContent:()=>void;onManage:()=>void;
}) {
  useHostLocale();
  const {value,error}=useNoteSetup(noteId);
  const {open,busy,failure}=useInitializationConversation(noteId,onOpenSession);
  const initialization=value?initializationState(value):undefined;
  const primaryOpen=!initialization?.blocked;
  return <section className="drawer-content note-setup">
    <header className="management-heading"><div><h2>{ui("开始使用")}</h2><p>{ui("Worka 会复用已有连接，完成准备并核验实际使用。")}</p></div></header>
    {error && <p className="form-error" role="alert"><AlertCircle size={13} />{error}</p>}
    {!value && !error && <p className="drawer-muted" role="status">{ui.rich("正在检查设置…")}</p>}
    {value && <>
      <div className={`note-setup-facts${initialization?.blocked?' is-pending':initialization?.state==='verified'?' is-ready':''}`}>
        <p><i aria-hidden="true" />{initializationLabel(value)}</p>
        {initialization?.message&&<small>{initialization.message}</small>}
        {initialization?.verification&&<small>{initialization.verification}</small>}
        {(value.paused || value.desktopPaused) && <small>{ui.rich("后台工作暂停中，设置好后可以再开启。")}</small>}
      </div>
      <div className="note-setup-actions">
        {primaryOpen&&<Button size="sm" variant="default" onClick={onOpenContent}>{ui.rich('打开便笺')}</Button>}
        <Button size="sm" variant={primaryOpen?'secondary': "default"} disabled={busy} onClick={()=>void open(!!initialization?.sessionId)}>{busy&&<LoaderCircle size={16} className="animate-spin" />}{initializationAction(initialization,busy)}</Button>
        <Button size="sm" variant="ghost" onClick={onManage}>{ui.rich("查看配置")}</Button>
      </div>
      {failure && <p className="form-error" role="alert"><AlertCircle size={13} />{failure}</p>}
      {!!value.relations.length && <section className="drawer-section note-setup-links"><div className="section-heading"><span className="section-label">{ui.rich("连线")}</span><small>{value.relations.length}</small></div>
        <ul>{value.relations.map(relation=><li key={relation.id}><GitBranch size={14} aria-hidden="true" /><span>{relation.name}</span>{!relation.enabled&&<StatusBadge>{ui("已停用")}</StatusBadge>}</li>)}</ul>
      </section>}
    </>}
  </section>;
}

/** Preparation stays prominent only while there is something to finish. */
export function NoteSetupLink({noteId,onOpen,onlyWhenNeeded=false}: {noteId:string;onOpen:()=>void;onlyWhenNeeded?:boolean}) {
  const {value,error}=useNoteSetup(noteId);
  const needsSetup=!!value&&needsNoteSetup(value);
  if(onlyWhenNeeded&&!needsSetup&&!error)return null;
  return <section className="management-config-block management-setup-link">
    <div><strong>{needsSetup?ui('开始使用'):ui('检查与修复')}</strong>
      <p>{error??(value?initializationLabel(value):ui('正在检查设置…'))}</p></div>
    <Button size="sm" variant={needsSetup? "default" :'secondary'} onClick={onOpen}>{needsSetup?ui('继续设置'):ui('查看')}</Button>
  </section>;
}

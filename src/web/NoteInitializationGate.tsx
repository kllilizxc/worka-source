import { Button } from '@realiz3r/worka-ui/components/ui/button';
import { useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { NoteIcon } from '../../sdk/react/src/note-icon';
import type { NoteIcon as Icon } from '@dsh-workbench/runtime/internal';
import { ResourceClientContext, NoteNavigation } from './runtime-contexts';
import { useCardStatus, useDesktopRenderer } from './desktop/context';
import { useWorkbenchClient, useWorkbenchRpc } from './connection-context';
import { useNoteSetup, useInitializationConversation } from './NoteSetup';
import { initializationAction, initializationLabel, initializationState } from './note-initialization-state';
import { errorMessage } from './view-model';
import { ui } from './ui-copy';
import './note-initialization.css';

type Props = {noteId:string;source:string;name:string;icon?:Icon;mode:'compact'|'expanded';onOpenSession?:(id:string)=>void|Promise<void>;pendingFallback?:ReactNode;children:ReactNode};

/** Gate only the view. Actions, queries and the ordinary conversation remain hosted independently. */
export function NoteInitializationGate(props:Props) {
  const client=useWorkbenchClient();
  const host=useContext(ResourceClientContext);
  if(!host)return props.children;
  return <InitializationGate key={JSON.stringify([client.transport.connectionId,client.transport.profileKey,props.noteId])} {...props}/>;
}

function InitializationGate({noteId,name,icon,mode,onOpenSession,pendingFallback,children}:Props) {
  const client=useWorkbenchClient();
  const {value,error,refresh}=useNoteSetup(noteId);
  const rpc=useWorkbenchRpc();
  const navigation=useContext(NoteNavigation);
  const {open,busy,failure}=useInitializationConversation(noteId,async id=>{if(onOpenSession)await onOpenSession(id);else navigation?.openConversation?.({sessionId:id});});
  const [refreshError,setRefreshError]=useState('');
  const retryAttempts=useRef(0);
  const operation=value?.prerequisites?.find(item=>item.executionId);
  const state=value?initializationState(value):undefined;
  // The SDK decides whether to show an inline configuration form or its setup
  // guide. Blocking the iframe here would make configurationInView unreachable.
  const configurationOnly=!!value?.missingConfig.length&&!value.missingCapabilities.length
    && !value.prerequisites?.some(item=>!item.optional&&item.status!=='verified')
    && state?.state==='required';
  // A previously published view survives provider restoration failures; first-use
  // configuration still gates notes which do not yet have the required inputs.
  const available=!!value&&!error&&(!state?.blocked||configurationOnly||!!value.providerRestoreError&&!value.missingConfig.length);
  // A later outage must not destroy an already-mounted view or its unsaved work.
  const [admitted,setAdmitted]=useState(false);
  useLayoutEffect(()=>{if(available){setAdmitted(true);retryAttempts.current=0;}},[available]);
  useEffect(()=>{
    if(admitted||value||!error)return;
    let cancelled=false;
    let timer:ReturnType<typeof setTimeout>|undefined;
    const run=()=>{
      clearTimeout(timer);
      if(cancelled)return;
      void refresh().catch(()=>{});
    };
    const schedule=()=>{
      clearTimeout(timer);
      if(cancelled||document.visibilityState==='hidden'||navigator.onLine===false)return;
      const delays=[2_000,4_000,8_000,16_000,30_000];
      const delay=delays[Math.min(retryAttempts.current++,delays.length-1)]!;
      timer=setTimeout(()=>{if(document.visibilityState!=='hidden'&&navigator.onLine!==false)run();},delay);
    };
    schedule();
    const wake=()=>{if(document.visibilityState!=='hidden'&&navigator.onLine!==false)run();};
    const release=client.subscribeToConnection?.(undefined,reconnected=>{if(reconnected)run();});
    window.addEventListener('online',wake);
    document.addEventListener('visibilitychange',wake);
    return()=>{cancelled=true;clearTimeout(timer);release?.();window.removeEventListener('online',wake);document.removeEventListener('visibilitychange',wake);};
  },[admitted,value,error,refresh,client]);
  const startup=useDesktopRenderer()?.cardPictures?.startup;
  const waitingForSetup=!admitted&&!value&&!error;
  useLayoutEffect(()=>{if(waitingForSetup)startup?.(noteId,'setup-wait');},[waitingForSetup,noteId,startup]);
  // A blocked view has no iframe to publish its own picture.
  const status=error?ui('没能检查便笺设置'):operation?.message??(value&&initializationLabel(value));
  useCardStatus(noteId,admitted||available?undefined:status,'setup');
  if(admitted||available)return <div className="note-connected-content">
    {children}
    {value?.prerequisites?.some(item=>item.recoveryRequired)&&<div className="note-connection-notice" role="status">
      <span title={value.prerequisites.find(item=>item.recoveryRequired)?.message}>{ui('同步已暂停')}</span>
      <Button size="sm" variant="ghost" disabled={busy} onClick={()=>void open(false)}>{ui('恢复')}</Button>
      {failure&&<span>{failure}</span>}
    </div>}
  </div>;
  // Keep the existing overview while checking setup; a real setup requirement
  // or failure still owns its actionable view below.
  if(!value&&!error&&pendingFallback)return pendingFallback;
  const retry=async()=>{setRefreshError('');try{await refresh();}catch(cause){setRefreshError(errorMessage(cause));}};
  return <section className={`note-initialization note-initialization-${mode}`} aria-label={name} data-note-host-presentation={mode}>
    <header><NoteIcon icon={icon} size={mode==='compact'?20:28}/><strong title={name}>{name}</strong></header>
    <p className="note-initialization-status" role="status">{status??ui('正在检查设置…')}</p>
    {mode==='compact'?<p className="note-initialization-description">{ui('打开便笺，完成连接和准备。')}</p>:<>
      {!operation?.message&&<p className="note-initialization-description">{state?.message??ui('Worka 会复用已有连接，完成准备并核验实际使用。')}</p>}
      {error&&<p role="alert">{error}</p>}
      <div className="note-initialization-actions">
        {operation?.executionId&&<Button variant="secondary" onClick={()=>void rpc('commands.cancel',{executionId:operation.executionId!}).catch(cause=>setRefreshError(errorMessage(cause)))}>{ui('取消')}</Button>}
        {!operation&&(value||error)&&<Button variant="default" disabled={busy} onClick={()=>void open(!!state?.sessionId)}>{initializationAction(state,busy)}</Button>}
        {error&&<Button variant="secondary" onClick={()=>void retry()}>{ui('重新检查')}</Button>}
      </div>
      {(failure||refreshError)&&<p role="alert">{failure||refreshError}</p>}
    </>}
  </section>;
}

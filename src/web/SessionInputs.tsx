import { useContext, useEffect, useId, useState, useSyncExternalStore } from 'react';
import { X } from 'lucide-react';
import type { SessionInputView } from '../session-inputs';
import { useWorkbenchClient } from './connection-context';
import { ResourceClientContext } from './runtime-contexts';
import { useResourceValue } from './use-resource-value';
import { errorMessage } from './view-model';
import { ui } from './ui-copy';
import type { WorkbenchClient } from './api';
import './session-inputs.css';

type Operation='submit'|'cancel';
type Receipt={request:SessionInputView;operation:Operation;busy:boolean;accepted:boolean;error?:string;sessions:Set<string>};
const inputKey=(request:SessionInputView)=>`${request.id}:${request.generation}`;
type Draft={id:string;value:string;sessions:Set<string>};
type Drafts=Map<string,Draft>;
type InputState={owner:string;drafts:Drafts;receipts:Record<string,Receipt>;listeners:Set<()=>void>};
// Keep pending fields across ordinary view/session handoffs, only in this client page's memory.
// The authenticated client owns the cache; another backend/profile never sees its fields.
const inputStates=new WeakMap<WorkbenchClient,InputState>();
function inputState(client:WorkbenchClient):InputState {
  const owner=JSON.stringify([client.transport.connectionId,client.transport.profileKey]);
  let state=inputStates.get(client);
  if(!state||state.owner!==owner){state={owner,drafts:new Map(),receipts:{},listeners:new Set()};inputStates.set(client,state);}
  return state;
}

/** Secure credential requests are accessories to the existing ordinary conversation. */
export function SessionInputs({sessionId,requestId}:{sessionId:string;requestId?:string}) {
  const client=useWorkbenchClient();
  const host=useContext(ResourceClientContext);
  if(!host)return null;
  return <Inputs key={JSON.stringify([client.transport.connectionId,client.transport.profileKey,sessionId])} sessionId={sessionId} state={inputState(client)} requestId={requestId}/>;
}

function Inputs({sessionId,state,requestId}:{sessionId:string;state:InputState;requestId?:string}) {
  const host=useContext(ResourceClientContext);
  const client=useWorkbenchClient();
  const {drafts}=state;
  const {value,error}=useResourceValue<SessionInputView[]>(host,'session.inputs',{sessionId});
  const receipts=useSyncExternalStore(listener=>{state.listeners.add(listener);return()=>{state.listeners.delete(listener);};},()=>state.receipts);
  const setReceipts=(update:(current:Record<string,Receipt>)=>Record<string,Receipt>)=>{
    state.receipts=update(state.receipts);state.listeners.forEach(listener=>listener());
  };
  useEffect(()=>{
    if(!value)return;
    const live=new Set(value.map(inputKey));
    for(const [key,draft] of drafts){
      if(value.some(row=>row.id===draft.id&&(inputKey(row)!==key||row.status!=='pending'))
        ||draft.sessions.has(sessionId)&&!live.has(key))drafts.delete(key);
      else if(live.has(key))draft.sessions.add(sessionId);
    }
    for(const key of live)receipts[key]?.sessions.add(sessionId);
    const removed=Object.entries(receipts).filter(([id,receipt])=>value.some(row=>row.id===receipt.request.id&&row.generation>receipt.request.generation)||receipt.sessions.has(sessionId)&&!live.has(id)&&!receipt.busy&&receipt.accepted&&!receipt.error).map(([id])=>id);
    if(removed.length)setReceipts(values=>Object.fromEntries(Object.entries(values).filter(([id])=>!removed.includes(id))));
  },[value,receipts,drafts,sessionId]);
  const respond=async(request:SessionInputView,operation:Operation,input=''):Promise<boolean>=>{
    const key=inputKey(request),previous=state.receipts[key];
    if(previous?.busy)return false;
    const receipt:Receipt={request,operation,busy:true,accepted:previous?.accepted??request.status!=='pending',sessions:new Set([...(previous?.sessions??[]),sessionId])};
    setReceipts(values=>({...values,[key]:receipt}));
    try {
      const result=operation==='submit'?await client.rpc('session.input.submit',{id:request.id,generation:request.generation,value:input}):await client.rpc('session.input.cancel',{id:request.id,generation:request.generation});
      drafts.delete(key);
      if(state.receipts[key]===receipt){
        if(result.continuationErrors?.length)setReceipts(values=>({...values,[key]:{...receipt,busy:false,accepted:true,error:result.continuationErrors!.join('\n')}}));
        else {
          setReceipts(values=>({...values,[key]:{...receipt,busy:false,accepted:true}}));
        }
      }
      return true;
    }catch(cause){
      if(state.receipts[key]===receipt)setReceipts(values=>({...values,[key]:{...receipt,busy:false,error:errorMessage(cause)}}));
      return false;
    }
  };
  const requests=new Map((value??[]).map(row=>[inputKey(row),row]));
  for(const receipt of Object.values(receipts)){
    const key=inputKey(receipt.request);
    if((receipt.sessions.has(sessionId)||requests.has(key))&&!value?.some(row=>row.id===receipt.request.id&&row.generation!==receipt.request.generation))requests.set(key,requests.get(key)??receipt.request);
  }
  if(requestId)for(const [key,row] of requests)if(row.id!==requestId)requests.delete(key);
  if(!requests.size&&!error)return null;
  return <div className="session-inputs" aria-label={ui('等待你输入')}>
    {error&&<p className="session-input-error" role="alert">{error}</p>}
    {[...requests.values()].map(request=><SessionInput key={inputKey(request)} request={request} drafts={drafts} sessionId={sessionId} receipt={receipts[inputKey(request)]??(request.continuationPending?{request,operation:request.status==='cancelled'?'cancel':'submit',busy:false,accepted:true,sessions:new Set([sessionId])}:undefined)} respond={respond}/>)}
  </div>;
}

function SessionInput({request,receipt,respond,drafts,sessionId}:{request:SessionInputView;receipt?:Receipt;respond:(request:SessionInputView,operation:Operation,input?:string)=>Promise<boolean>;drafts:Drafts;sessionId:string}) {
  const inputId=useId();
  const key=inputKey(request);
  const [draft,updateDraft]=useState(()=>request.status==='pending'?drafts.get(key)?.value??'':'');
  const setDraft=(value:string)=>{
    const sessions=drafts.get(key)?.sessions??new Set<string>();sessions.add(sessionId);
    drafts.delete(key);drafts.set(key,{id:request.id,value,sessions});
    while(drafts.size>128)drafts.delete(drafts.keys().next().value!);
    updateDraft(value);
  };
  useEffect(()=>{if(receipt?.accepted){drafts.delete(key);updateDraft('');}},[receipt?.accepted,drafts,key]);
  const submit=async()=>{if(await respond(request,'submit',draft))setDraft('');};

  return <form className="session-input" onSubmit={event=>{event.preventDefault();void submit();}}>
    <div className="session-input-top">
      <label htmlFor={inputId} title={request.description ? `${request.title}\n${request.description}` : request.title}>
        {request.title}
      </label>
      {!receipt?.accepted&&<button type="button" className="session-input-dismiss" aria-label={ui('暂缓')} title={ui('暂缓')} disabled={receipt?.busy} onClick={()=>void respond(request,'cancel')}>
        <X size={14} aria-hidden="true"/>
      </button>}
    </div>

    {receipt?.accepted ? (
      <div className="session-input-bar is-accepted">
        <span className="session-input-accepted">{ui('输入已处理，正在恢复对话。')}</span>
        <button type="button" className="session-input-submit" disabled={receipt.busy} onClick={()=>void respond(request,receipt.operation)}>
          {ui('重试继续对话')}
        </button>
      </div>
    ) : (
      <div className="session-input-bar">
        <div className="session-input-pill">
          <input
            id={inputId}
            type="password"
            className="session-input-control"
            value={draft}
            placeholder="••••••••"
            onChange={event=>setDraft(event.currentTarget.value)}
            autoComplete="new-password"
            spellCheck={false}
            disabled={receipt?.busy}
          />
        </div>
        <button
          type="submit"
          className="session-input-submit"
          aria-label={receipt?.busy?ui('正在提交…'):ui('保存并继续')}
          disabled={receipt?.busy||!draft.trim()}
        >
          {receipt?.busy ? '…' : ui('保存')}
        </button>
      </div>
    )}
    {receipt?.error&&<p className="session-input-error" role="alert">{receipt.error}</p>}
  </form>;
}

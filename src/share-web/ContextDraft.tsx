import { Button, Label, Textarea } from "@realiz3r/worka-ui";
import {RegionSelection,type RegionEvidence} from './RegionSelection';
import {useRef,useState,type RefObject} from 'react';
import type {RemoteOperation} from '../../sdk/remote-access/src';

type ContextOperation=Extract<RemoteOperation,{kind:'context'}>;
type Draft={body:string;pending?:ContextOperation;region?:RegionEvidence};
/** The owner sends from their native conversation; this only submits draft evidence. */
export function ContextDraft({noteId,stateRevision,storageKey,submit,frame,token}:{frame:RefObject<HTMLIFrameElement|null>;token:string;noteId:string;stateRevision:string|null;storageKey:string;submit:(operation:ContextOperation)=>Promise<{accepted:boolean;status:string}>}){
  const [draft,setDraft]=useState<Draft>(()=>{try{const value=JSON.parse(sessionStorage.getItem(storageKey)??'null');return value&&typeof value.body==='string'?value:{body:''}}catch{return {body:''}}});
  const [selecting,setSelecting]=useState(false);
  const [busy,setBusy]=useState(false),[notice,setNotice]=useState('');
  const locked=useRef(false);
  function remember(next:Draft){setDraft(next);try{if(next.body||next.pending||next.region)sessionStorage.setItem(storageKey,JSON.stringify(next));else sessionStorage.removeItem(storageKey)}catch{}}
  async function add(){
    if(locked.current||selecting||!draft.body.trim())return;
    locked.current=true;setBusy(true);setNotice('');
    const pending=draft.pending??{kind:'context' as const,noteId,requestId:crypto.randomUUID(),input:{body:draft.body,capturedAt:Date.now(),...(stateRevision?{stateRevision}:{}),...draft.region}};
    remember({...draft,pending});
    try{
      const result=await submit(pending);
      remember({body:''});
      setNotice(result.status==='pending'?'已加入主人指定会话的待发送上下文，由主人决定发送。':result.status==='removed'?'这条批注已被主人移除，没有重新添加。':'这条批注已由主人处理，没有重复添加。');
    }catch(error){setNotice(error instanceof Error?error.message:'提交结果未确认，草稿已保留。')}
    finally{locked.current=false;setBusy(false)}
  }
  return <div role="region" className="remote-context overflow-auto" aria-label="访客批注">
    {selecting&&<RegionSelection frame={frame} token={token} stateRevision={stateRevision} finish={region=>{setSelecting(false);if(region)remember({...draft,region})}}/>}
    <div className="remote-share-draft-actions"><Button size="sm" variant="ghost" disabled={busy||!!draft.pending||selecting} onClick={()=>setSelecting(true)}>选择批注范围</Button>{draft.region&&<Button size="sm" variant="ghost" disabled={busy||!!draft.pending||selecting} onClick={()=>remember({...draft,region:undefined})}>改为整张便笺</Button>}</div>
    {draft.region&&<p>已选择范围{draft.region.quote?`：${draft.region.quote}`:'（此区域没有可提取的文字）'}</p>}
    <Label className="grid gap-2">
      <span>批注</span><Textarea rows={2} placeholder="说明希望主人查看的内容" value={draft.body} onChange={(event) => ((body) =>remember({...draft,body}))(event.currentTarget.value)} disabled={busy||!!draft.pending||selecting} aria-label="批注内容" />
    </Label>
    <div className="remote-share-draft-actions"><Button size="sm" disabled={busy||selecting||!draft.body.trim()} onClick={()=>{void add();}}>{busy?'正在加入…':draft.pending?'重试加入上下文':'加入主人待发送上下文'}</Button>
      {draft.pending&&<><Button size="sm" variant="ghost" onClick={()=>{void navigator.clipboard.writeText(draft.body).catch(()=>setNotice('复制失败，请保留草稿后重试。'));}}>复制批注</Button><Button size="sm" variant="ghost" disabled={busy} onClick={()=>{remember({body:''});setNotice('');}}>放弃本地草稿</Button></>}
    </div>
    <p role="status">{notice||'不会自动发送消息或运行任务。'}</p>
  </div>;
}

import { Button } from "@realiz3r/worka-ui";
import {useEffect,useRef,useState,type RefObject} from 'react';
import {createPortal} from 'react-dom';
import {IFRAME_BRIDGE_VERSION} from '../../sdk/runtime/src/bridge';
import {validAnnotationReply} from '../web/annotation-bridge-validation';
import type {AnnotationProbeResult} from '../web/annotation-frame-registry';
export type RegionEvidence={capturedAt:number;stateRevision?:string;quote?:string;quoteMethod?:'region-intersection';quoteTruncated?:boolean;viewport:{width:number;height:number};rect:{x:number;y:number;width:number;height:number}};
/** Reuse the host's region probe; an opaque frame is authenticated by source + bridge token. */
export function RegionSelection({frame,token,stateRevision,finish}:{frame:RefObject<HTMLIFrameElement|null>;token:string;stateRevision:string|null;finish:(value?:RegionEvidence)=>void}){
 const start=useRef<{x:number;y:number;pointerId:number}|undefined>(undefined),pending=useRef(false);
 const [rect,setRect]=useState<RegionEvidence['rect']>(),[error,setError]=useState('');
 const clean=useRef<()=>void>(()=>{}),overlay=useRef<HTMLDivElement>(null);
 useEffect(()=>{overlay.current?.focus();return()=>clean.current()},[]);
 const host=frame.current?.parentElement;if(!host)return null;
 function point(event:React.PointerEvent<HTMLDivElement>){const bounds=event.currentTarget.getBoundingClientRect();return {x:Math.max(0,Math.min(bounds.width,event.clientX-bounds.left)),y:Math.max(0,Math.min(bounds.height,event.clientY-bounds.top))}}
 function capture(value:RegionEvidence['rect']){
  const element=frame.current,child=element?.contentWindow;if(!element||!child)return;
  if(value.width<4||value.height<4){setError('请拖动选择一块内容。');return}
  pending.current=true;setError('正在读取选区…');
  const generation=crypto.randomUUID(),requestId=crypto.randomUUID(),deadline=Date.now()+1500;
  const viewport={width:element.clientWidth,height:element.clientHeight};
  const evidence:RegionEvidence={capturedAt:Date.now(),...(stateRevision?{stateRevision}:{}),viewport,rect:value};
  const cleanup=()=>{clearTimeout(timer);window.removeEventListener('message',receive);pending.current=false};
  const receive=(event:MessageEvent)=>{
   const message=event.data;
   if(event.source!==child||event.origin!=='null'||message?.bridge!=='dsh-workbench-iframe'||message.version!==IFRAME_BRIDGE_VERSION||message.token!==token||message.kind!=='annotation'||message.requestId!==requestId)return;
   if(!validAnnotationReply(message,{generation,deadline,action:'probe'},generation))return;
   const result=message as AnnotationProbeResult;
   if(result.viewport.width!==viewport.width||result.viewport.height!==viewport.height)return;
   cleanup();
   // Keep the quote within the host's UTF-8 bound, including non-ASCII text.
   const quote=result.text?.exact.slice(0,4000);
   finish({...evidence,...(quote?{quote,quoteMethod:'region-intersection' as const,quoteTruncated:!!result.text?.truncated||(result.text?.exact.length??0)>4000}:{})});
  };
  const timer=setTimeout(()=>{cleanup();setError('暂时无法读取选区，请重新选择或取消。')},1500);
  clean.current=cleanup;window.addEventListener('message',receive);
  child.postMessage({bridge:'dsh-workbench-parent',version:IFRAME_BRIDGE_VERSION,kind:'annotation',token,action:'probe',requestId,frameGeneration:generation,deadlineAt:deadline,rects:[value]},'*');
 }
 return createPortal(<div ref={overlay} className="remote-region" role="region" aria-label="选择批注范围" onPointerDown={event=>{if(start.current||pending.current||!event.isPrimary||event.button!==0||(event.target as Element).closest('button'))return;event.preventDefault();event.currentTarget.setPointerCapture(event.pointerId);start.current={...point(event),pointerId:event.pointerId};setRect(undefined);setError('')}} onPointerMove={event=>{if(!start.current||start.current.pointerId!==event.pointerId||pending.current)return;const end=point(event);setRect({x:Math.min(start.current.x,end.x),y:Math.min(start.current.y,end.y),width:Math.abs(end.x-start.current.x),height:Math.abs(end.y-start.current.y)})}} onPointerUp={event=>{if(!start.current||start.current.pointerId!==event.pointerId||pending.current)return;const end=point(event),begin=start.current;start.current=undefined;const value={x:Math.min(begin.x,end.x),y:Math.min(begin.y,end.y),width:Math.abs(end.x-begin.x),height:Math.abs(end.y-begin.y)};setRect(value);capture(value)}} onPointerCancel={event=>{if(start.current?.pointerId===event.pointerId){start.current=undefined;setRect(undefined)}}} onLostPointerCapture={event=>{if(start.current?.pointerId===event.pointerId){start.current=undefined;setRect(undefined)}}} onKeyDown={event=>{if(event.key==='Escape')finish()}} tabIndex={0}>
  <div className="remote-region-help"><span role="status">{error||'拖动选择要批注的内容'}</span><Button size="sm" variant="ghost" onClick={()=>finish()}>取消选区</Button></div>
  {rect&&<div className="remote-region-box" style={{left:rect.x,top:rect.y,width:rect.width,height:rect.height}}/>}
 </div>,host);
}

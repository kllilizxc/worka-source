import {useLayoutEffect,useMemo,useRef,useState} from 'react';
import type {PagedTodoItem} from './actions';
import type {TodoStatus} from './model';

type Counts=Record<TodoStatus,number>;
type Move={id:string;status:TodoStatus;beforeId?:string;afterId?:string};
type BoardView={active:boolean};
type Intent=Move&{item:PagedTodoItem;view:BoardView;summaryRevision?:string;committedRevision?:number;retryRefresh?:()=>Promise<void>;readError?:Error};
/** Only unconfirmed UI intent is local; the native pages remain authoritative. */
export function useOptimisticMoves(items:PagedTodoItem[],scope:string,summary:{counts:Counts;matched:Counts|null;revision:string}|undefined){
 const intents=useRef(new Map<string,Intent>()),[,redraw]=useState(0);
 const [error,setError]=useState<Error>();
 const view=useMemo<BoardView>(()=>({active:false}),[scope]);
 useLayoutEffect(()=>{
  view.active=true;
  // A page change retires its reads, but an outstanding write still owns its card.
  let retired=false;
  for(const [id,intent] of intents.current){
   if(intent.view!==view&&intent.committedRevision!==undefined){intents.current.delete(id);retired=true;}
  }
  if(retired)redraw(value=>value+1);
  return ()=>{view.active=false;};
 },[view]);
 const changed=()=>redraw(value=>value+1);
 const visible=[...intents.current.values()].filter(intent=>intent.view===view);
 // Lane subscriptions can overlap even when there is no local move. Keep the newest row in its lane's order.
 const latestRowIndexes = new Map<string, number>();
 for (const [index, item] of items.entries()) {
  const previousIndex = latestRowIndexes.get(item.id);
  if (previousIndex === undefined || (item.itemRevision ?? -1) > (items[previousIndex]!.itemRevision ?? -1)) {
   latestRowIndexes.set(item.id, index);
  }
 }
 const projected = items.filter((item, index) => latestRowIndexes.get(item.id) === index);
 for(const intent of visible){
  const currentIndex = projected.findIndex(item => item.id === intent.id);
  const current = projected[currentIndex];
  // Keep server placement once a row has caught up to the receipt.
  if (intent.committedRevision !== undefined && current?.itemRevision !== undefined && current.itemRevision >= intent.committedRevision) continue;
  if (currentIndex >= 0) projected.splice(currentIndex, 1);
  const before=projected.findIndex(item=>item.id===intent.beforeId),after=projected.findIndex(item=>item.id===intent.afterId);
  projected.splice(before>=0?before:after>=0?after+1:projected.length,0,{...(current ?? intent.item),status:intent.status});
 }
 const adjust=(counts:Counts|undefined)=>{
  if(!counts||!summary)return counts;
  const next={...counts};
  for(const intent of visible){
   // A newer aggregate may already include an in-flight move before any lane refreshes.
   const beforeMove = intent.committedRevision === undefined
    ? summary.revision === intent.summaryRevision
    : Number(summary.revision) < intent.committedRevision;
   if(beforeMove&&intent.item.status!==intent.status){next[intent.item.status]--;next[intent.status]++;}
  }
  return next;
 };
 const run=async(input:Move,submit:()=>Promise<{revision:string}|undefined>,refresh:()=>Promise<void>)=>{
  if(intents.current.has(input.id))return false;
  const itemIndex = latestRowIndexes.get(input.id);
  if (itemIndex === undefined) return false;
  const item = items[itemIndex]!;
  const intent:Intent={...input,item,view,summaryRevision:summary?.revision};
  intents.current.set(input.id,intent);setError(undefined);changed();
  const remove=()=>{if(intents.current.get(input.id)===intent){intents.current.delete(input.id);changed();}};
  let result;
  try{result=await submit();}catch(cause){setError(cause instanceof Error?cause:Error(String(cause)));remove();return false;}
  if(!result){remove();return false;}
  if(!view.active){remove();return true;}
  intent.committedRevision=Number(result.revision);changed();
  const finish=async()=>{
   if(!view.active||intents.current.get(input.id)!==intent)return;
   try{await refresh();remove();}catch(cause){
    if(!view.active){remove();return;}
    if(intents.current.get(input.id)!==intent)return;
    intent.readError=cause instanceof Error?cause:Error(String(cause));intent.retryRefresh=finish;changed();
   }
  };
  await finish();
  return true;
 };
 return {items:projected,counts:adjust(summary?.counts),matched:adjust(summary?.matched??undefined),busy:(id:string)=>intents.current.has(id),run,error:visible.find(intent=>intent.readError)?.readError??error,
  retryRefresh:visible.some(intent=>intent.retryRefresh)?async()=>{await Promise.all(visible.map(intent=>intent.retryRefresh?.()));}:undefined};
}

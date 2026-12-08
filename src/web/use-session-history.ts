import {useCallback,useEffect,useMemo,useRef,useState} from 'react';
import type {SessionSummary} from './api';
import type {ResourceClient} from './resource-client';
import {useResourceValue} from './use-resource-value';
import {errorMessage} from './view-model';

export type SessionHistoryCounts={total:number;waiting:number;running:number;today:number;yesterday:number;week:number;earlier:number};
type Page={sessions:SessionSummary[];counts:SessionHistoryCounts;nextCursor?:string;removed?:string[]};

/** Keep loaded history while a fresh first page promotes updated conversations. */
export function useSessionHistory(client:ResourceClient,active:boolean,query:string) {
  const [search,setSearch]=useState(query);
  useEffect(()=>{const timer=setTimeout(()=>setSearch(query),200);return()=>clearTimeout(timer);},[query]);
  const [clock,setClock]=useState(()=>Date.now());
  const dates=useMemo(()=>{const now=new Date(clock),today=new Date(now.getFullYear(),now.getMonth(),now.getDate()).getTime(),day=24*60*60*1000;
    return {today,yesterday:today-day,week:today-6*day};},[clock]);
  useEffect(()=>{
    const now=new Date(),next=new Date(now.getFullYear(),now.getMonth(),now.getDate()+1).getTime();
    const timer=setTimeout(()=>setClock(Date.now()),Math.max(1,next-now.getTime()+1));
    return()=>clearTimeout(timer);
  },[clock]);
  const input=active?{page:1,...dates,...(search.trim()?{query:search.trim()}: {})}:null;
  const key=input?JSON.stringify(input):'';
  const first=useResourceValue<Page>(client,'session.list',input);
  const [older,setOlder]=useState<{key:string;rows:SessionSummary[];cursor?:string;loaded:boolean;removed:string[]}>({key:'',rows:[],loaded:false,removed:[]});
  const [loading,setLoading]=useState(false),[error,setError]=useState<string>();
  const abort=useRef<AbortController|undefined>(undefined);
  const previousFirst=useRef<{key:string;rows:SessionSummary[]}|undefined>(undefined);
  const displaced=useRef(new Set<string>());
  useEffect(()=>{abort.current?.abort();abort.current=new AbortController();previousFirst.current=undefined;displaced.current.clear();setOlder(current=>current.key===key&&!current.rows.length&&current.cursor===undefined&&!current.loaded&&!current.removed.length?current:{key,rows:[],loaded:false,removed:[]});setLoading(false);setError(undefined);
    return()=>abort.current?.abort();},[key]);
  useEffect(()=>{
    if(!first.value)return;
    const prior=previousFirst.current,current=Array.isArray(first.value)?first.value:first.value.sessions??[];
    previousFirst.current={key,rows:current};
    const present=new Set(current.map(row=>row.id));
    setOlder(state=>state.key===key&&state.removed.some(id=>present.has(id)) ? {...state,removed:state.removed.filter(id=>!present.has(id))} : state);
    if(!prior || prior.key!==key)return;
    for(const row of prior.rows)if(!present.has(row.id))displaced.current.add(row.id);
    for(const id of present)displaced.current.delete(id);
    const ids=[...displaced.current];if(!ids.length)return;
    const scope=new AbortController();
    void (async()=>{
      try {
        const results=[];
        for(let offset=0;offset<ids.length;offset+=1000)results.push(await client.get<{sessions:SessionSummary[]}>('session.history.retained',
          {ids:ids.slice(offset,offset+1000),...(search.trim()?{query:search.trim()}:{})}).read(true,scope.signal));
        if(scope.signal.aborted)return;
        const retained=results.flatMap(result=>result?.sessions??[]),kept=new Set(retained.map(row=>row.id));
        for(const id of ids)displaced.current.delete(id);
        setOlder(state=>{
          if(state.key!==key)return state;
          const removed=new Set(state.removed);for(const id of ids)if(!kept.has(id))removed.add(id);else removed.delete(id);
          return {...state,rows:[...state.rows.filter(row=>!ids.includes(row.id)),...retained],removed:[...removed]};
        });
      } catch(cause){if(!scope.signal.aborted)setError(errorMessage(cause));}
    })();
    return()=>scope.abort();
  },[client,key,first.value,search]);
  const cursor=older.key===key&&older.loaded?older.cursor:first.value?.nextCursor;
  const rows=useMemo(()=>{
    const byId=new Map<string,SessionSummary>();
    for(const row of older.key===key?older.rows:[])byId.set(row.id,row);
    for(const row of Array.isArray(first.value)?first.value:first.value?.sessions??[])byId.set(row.id,row);
    if(older.key===key)for(const id of older.removed)byId.delete(id);
    return [...byId.values()].sort((a,b)=>(Date.parse(b.updatedAt??'')||0)-(Date.parse(a.updatedAt??'')||0)||(a.id<b.id?1:a.id>b.id?-1:0));
  },[older,key,first.value]);
  const loadMore=useCallback(async()=>{
    if(!input||!cursor||loading)return;
    const scope=abort.current;setLoading(true);setError(undefined);
    try {
      const page=await client.get<Page>('session.list',{...input,cursor}).read(true,scope?.signal);
      if(scope?.signal.aborted||!page)return;
      setOlder(current=>{
        const removed=new Set([...(current.key===key?current.removed:[]),...(page.removed??[])]);
        for(const row of page.sessions)removed.delete(row.id);
        return {key,rows:[...(current.key===key?current.rows:[]),...page.sessions].filter(row=>!removed.has(row.id)),cursor:page.nextCursor,loaded:true,removed:[...removed]};
      });
    } catch(cause) {
      if(!scope?.signal.aborted){
        const message=errorMessage(cause);
        if(message.includes('Session cursor expired')) {setOlder({key,rows:[],loaded:false,removed:[]});void client.get<Page>('session.list',input).read(true).catch(()=>{});}
        else setError(message);
      }
    }
    finally {if(!scope?.signal.aborted)setLoading(false);}
  },[client,key,cursor,loading]);
  const retry=useCallback(()=>{if(input)void client.get<Page>('session.list',input).read(true).catch(()=>{});},[client,key]);
  return {value:first.value?rows:undefined,counts:first.value?.counts,error:error??first.error,loading:loading||first.loading,stale:first.stale,
    hasMore:!!cursor,loadMore,retry,searchPending:search!==query};
}

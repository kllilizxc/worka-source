import {useEffect,useState} from 'react';
import {useNote} from '@realiz3r/worka-react';
import {ui} from './messages';

/** Each page is bounded; a changed revision never yields a mixed document. */
export function FeatureBody({id,body,hasBody}:{id:string;body?:string;hasBody?:boolean}) {
  const {actions}=useNote<typeof import('./actions')>();
  const [state,setState]=useState<{id:string;text?:string;error?:string}>({id});
  useEffect(()=>{
    if(body !== undefined || !hasBody)return;
    let active=true;
    void (async()=>{
      let cursor:string|undefined,revision:string|undefined,text='';
      do {
        const page=await actions.readBodyPage({id,...(cursor?{cursor}:{})});
        if (!active) return;
        if(revision !== undefined && revision !== page.revision)throw Error(ui('正文已变化，请重新打开'));
        revision=page.revision;text+=page.text;cursor=page.next;
      } while(cursor);
      setState({id,text});
    })().catch(error=>{if(active)setState({id,error:error instanceof Error?error.message:String(error)});});
    return ()=>{active=false;};
  },[id,body,hasBody,actions.readBodyPage]);
  if(body !== undefined)return <>{body}</>;
  if(!hasBody)return null;
  if(state.id!==id || state.text===undefined && !state.error)return <span role="status">{ui('正在读取正文…')}</span>;
  return state.error ? <span role="alert">{state.error}</span> : <>{state.text}</>;
}

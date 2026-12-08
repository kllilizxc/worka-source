/** Optional stdout protocol. Progress is descriptive; it never establishes readiness. */
export type PreviewProgress = {
  stage:string;
  message:string;
  receivedAt:number;
  stageStartedAt:number;
  tasks?:{id:string;status:"running"|"completed"|"failed"}[];
  current?:number;
  total?:number;
};
export function parsePreviewProgress(line:string,now=Date.now(),previous?:PreviewProgress):PreviewProgress|undefined {
  if(line.length>8192)return;
  let event:any;
  try{event=JSON.parse(line);}catch{return;}
  if(event?.type!=='preview-progress'||typeof event.stage!=='string'||!event.stage.trim()||typeof event.message!=='string'||!event.message.trim())return;
  const clean=(text:string)=>text.replace(/(Bearer\s+)[^\s"']+/gi,'$1[redacted]').replace(/((?:password|token|secret|cookie|authorization|api[_-]?key)["']?\s*[:=]\s*["']?)[^\s,"';}]+/gi,'$1[redacted]').slice(0,1000);
  const stage=clean(event.stage).slice(0,100);
  const counts=Number.isInteger(event.current)&&Number.isInteger(event.total)&&event.total>0&&event.current>=0&&event.current<=event.total?{current:event.current,total:event.total}:{};
  const tasks=new Map((previous?.tasks??[]).map(t=>[t.id,t]));
  if(Array.isArray(event.tasks))for(const item of event.tasks.slice(0,100)){
    if(typeof item?.id==='string'&&item.id.length<=150&&['running','completed','failed'].includes(item.status))tasks.set(item.id,{id:item.id,status:item.status});
  }
  return {...(tasks.size?{tasks:[...tasks.values()]}:{}),stage,message:clean(event.message),receivedAt:now,stageStartedAt:previous?.stage===stage?previous.stageStartedAt:now,...counts};
}

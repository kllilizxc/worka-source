import type { IncomingMessage,ServerResponse } from 'node:http';
import { CloudControl,CloudControlError } from './cloud-control';

/** Kept outside ordinary author/user dispatch. The sandbox sidecar uses localhost. */
export async function cloudControlHttp(request:IncomingMessage,response:ServerResponse,control:CloudControl,ready:boolean) {
  try {
    if(request.method!=='POST')throw new CloudControlError(405,'POST required');
    if(!['127.0.0.1','::1','::ffff:127.0.0.1'].includes(request.socket.remoteAddress??''))throw new CloudControlError(403,'Local control only');
    if(!ready)throw new CloudControlError(503,'Workspace initialization is incomplete');
    const body=await new Promise<Buffer>((resolve,reject)=>{
      const chunks:Buffer[]=[];let bytes=0,settled=false;
      const done=(error?:Error)=>{if(settled)return;settled=true;clearTimeout(timer);request.off('data',data);request.off('end',end);request.off('error',failed);request.off('aborted',aborted);if(error){request.resume();reject(error);}else resolve(Buffer.concat(chunks));};
      const data=(chunk:Buffer)=>{bytes+=chunk.length;if(bytes>160*1024)done(new CloudControlError(413,'Control input exceeds budget'));else chunks.push(chunk);};
      const end=()=>done(),failed=(error:Error)=>done(error),aborted=()=>done(new CloudControlError(408,'Control input interrupted'));
      const timer=setTimeout(aborted,15000);timer.unref();request.on('data',data);request.once('end',end);request.once('error',failed);request.once('aborted',aborted);
    });
    let input:unknown;try{input=JSON.parse(body.toString());}catch{throw new CloudControlError(400,'Invalid JSON');}
    const result=await control.handle(request.headers.authorization,input);
    response.writeHead(200,{'content-type':'application/json','cache-control':'no-store'});response.end(JSON.stringify(result));
  }catch(error){response.writeHead(error instanceof CloudControlError?error.status:503,{'content-type':'application/json','cache-control':'no-store'});response.end(JSON.stringify({error:'cloud_control_unavailable'}));}
}

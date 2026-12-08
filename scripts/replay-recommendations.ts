import { parseComposerNextStep, type NextStepScope } from '../src/next-step-contract';
import type { ReplayRecommendation } from '../src/replay-evidence';
import type { RpcCallArguments } from '../src/rpc-methods';
import type { ResourceSnapshot } from '../src/resources/types';

interface RecommendationHost { rpc<T = unknown>(...call:RpcCallArguments):Promise<T> }

/** Read the suggestion already included in Home's completed reply; do not start inference. */
export async function captureRecommendation(host:RecommendationHost,
  input:{scope:NextStepScope & {sessionId:string};sourceRunId:string;sentAt:number;timeZone:string},
  options:{now?:()=>number;wait?:(ms:number)=>Promise<void>;timeoutMs?:number}={},
):Promise<ReplayRecommendation> {
  const now=options.now??Date.now,wait=options.wait??(ms=>new Promise(resolve=>setTimeout(resolve,ms)));
  const deadline=now()+(options.timeoutMs??180_000),result:ReplayRecommendation={...input.scope,sourceRunId:input.sourceRunId,timeZone:input.timeZone,outcome:'failure'};
  try {
    while(now()<deadline) {
      const session=await host.rpc<{status?:string;lastReplyAt?:number}>('session.get',{sessionId:input.scope.sessionId});
      if(session.status==='idle'&&session.lastReplyAt!==undefined&&session.lastReplyAt>=input.sentAt){result.sourceAt=session.lastReplyAt;break;}
      await wait(100);
    }
    if(result.sourceAt===undefined)return {...result,reason:'没有取得本轮已完成的会话结果'};
    const channel=await host.rpc<{id:string}>('resources.connect',{});
    try {
      const view=await host.rpc<ResourceSnapshot>('resources.read',{channel:channel.id,resource:{name:'conversation.nextStep',input:{desktopId:input.scope.desktopId}}});
      if(view.error||view.stale)throw Error(view.error??'建议尚未就绪');
      if(view.data===null)return {...result,outcome:'none'};
      const candidate=parseComposerNextStep(view.data);if(!candidate)throw Error('建议投影无效');
      const {token:_token,...evidence}=candidate;return {...result,outcome:'candidate',candidate:evidence};
    } finally {await host.rpc('resources.disconnect',{channel:channel.id});}
  } catch(error){return {...result,reason:error instanceof Error?error.message:String(error)};}
}

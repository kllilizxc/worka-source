import {z,isCommandOutcomeError,type NoteActionContext} from '@realiz3r/worka-runtime';
import {note} from './model';
import {projectTracker} from './projection';
export {note} from './model';
import {featureReceiptSchema,getFeatureSchema,getFeaturePagedSchema,summarySchema,viewSchema,pagedViewSchema,gameCandidateInputSchema,gameAdoptionSchema} from './schemas';

const bodyInput = z.object({ id: z.string().min(1), cursor: z.string().max(4096).optional() });
const viewPageInput = z.object({filter:z.enum(['all','has-links','pending','merged','archived']).optional(),search:z.string().max(1024).optional(),cursor:z.string().max(4096).optional(),ids:z.array(z.string()).max(21).optional()});
const directoryInput = z.object({ search: z.string().max(1024).optional(), cursor: z.string().max(4096).optional() });
const directoryEntry = z.object({ id: z.string(), title: z.string(), summary: z.string(),
  links: z.array(z.object({ repo: z.string(), repository: z.string().optional(), branches: z.array(z.string()) })) });

export const prepareRead = note.action({ visibility: 'public', idempotent: true, description: 'Prepare a local directory or body page without refreshing external systems.',
  input: z.discriminatedUnion('query', [
    z.object({query:z.literal('featureBody'),input:bodyInput}), z.object({query:z.literal('viewPage'),input:viewPageInput}), z.object({query:z.literal('existingFeatures'),input:directoryInput}),
    z.object({query:z.literal('getFeature'),input:z.object({id:z.string().min(1)})}),
    z.object({query:z.literal('getFeaturePaged'),input:z.object({id:z.string().min(1),existingCursor:z.string().max(4096).optional()})}),
    z.object({query:z.literal('summary'),input:z.object({})}), z.object({query:z.literal('diagnostics'),input:z.object({})}),
  ]),
  output: z.object({ready:z.literal(true),query:z.string()}),
}, async (ctx, request) => {
  const name = {featureBody:'body',viewPage:'page',existingFeatures:'directory',getFeature:'feature',getFeaturePaged:'record',summary:'summary',diagnostics:'diagnostics'}[request.query];
  const snapshot = await ctx.resources.revalidate({name:`extension.official-feature-tracker.${name}`,input:request.input});
  if (snapshot.error || !snapshot.data) throw Error(snapshot.error ?? '功能记录尚未就绪');
  return {ready:true as const,query:request.query};
});
export const featureBody = note.query({ visibility:'public', description:'Read a feature body in order; restart if its revision changes.',
  input:bodyInput, output:z.object({text:z.string(),revision:z.string(),next:z.string().optional()}),
}, async (ctx, input) => {
  const snapshot = await ctx.resources.read({name:'extension.official-feature-tracker.body',input});
  if (snapshot.error || !snapshot.data) throw Error(snapshot.error ?? '功能正文尚未就绪，请先调用 prepareRead');
  return snapshot.data as {text:string;revision:string;next?:string};
});
export const existingFeatures = note.query({ visibility:'public', description:'Search the feature directory in pages; follow next until it is absent.',
  input:directoryInput, output:z.object({items:z.array(directoryEntry),revision:z.string(),next:z.string().optional()}),
}, async (ctx, input) => {
  const snapshot = await ctx.resources.read({name:'extension.official-feature-tracker.directory',input});
  if (snapshot.error || !snapshot.data) throw Error(snapshot.error ?? '功能目录尚未就绪，请先调用 prepareRead');
  return snapshot.data as {items:z.output<typeof directoryEntry>[];revision:string;next?:string};
});

export const pagedView = note.query({visibility:'private', description:'Read one bounded filtered page or selected stable feature IDs.',
  input:viewPageInput,output:pagedViewSchema,
},async (ctx,input)=>{
  const [snapshot,candidates] = await Promise.all([
    ctx.resources.read<any>({name:'extension.official-feature-tracker.page',input}),
    ctx.resources.read<any>({name:'extension.cardgame-content.query',input:{op:'featureCandidates'}}).catch(()=>undefined),
  ]);
  if(snapshot.error || !snapshot.data) throw Error(snapshot.error ?? '功能页面尚未就绪');
  const items = candidates?.data?.items ?? [];
  return {...snapshot.data,features:snapshot.data.features.map((feature:any)=>({...feature,gameCandidates:items.filter((candidate:any)=>candidate.featureId===feature.id)}))};
});
export const readBodyPage = note.action({visibility:'private',idempotent:true,description:'Read one bounded feature body page without refreshing external systems.',
  input:bodyInput,output:z.object({text:z.string(),revision:z.string(),next:z.string().optional()}),
},async(ctx,input)=>{
  const snapshot=await ctx.resources.revalidate({name:'extension.official-feature-tracker.body',input});
  if(snapshot.error || !snapshot.data) throw Error(snapshot.error ?? '功能正文尚未就绪');
  return snapshot.data as {text:string;revision:string;next?:string};
});


// Refresh failures belong to resource snapshots, not to an already committed
// business write. The query displays that error; never turn it into a retry of
// the external command.
async function publishSnapshots(ctx: NoteActionContext<typeof note>, featureId?: string) {
  const requests = ['summary','diagnostics'].map(name=>({name:`extension.official-feature-tracker.${name}`,input:{}}));
  if(featureId) requests.push({name:'extension.official-feature-tracker.record',input:{id:featureId}} as typeof requests[number]);
  for(const request of requests) await ctx.resources.revalidate(request).catch(()=>undefined);
  await ctx.resources.revalidate({name:'extension.cardgame-content.query',input:{op:'featureCandidates'}}).catch(()=>undefined);
}

export const archived=note.event({visibility:'public', name:'features.archived',description:"用户归档一条稳定 feature ID；关联预览按此事件归档候选。",payload:z.object({featureId:z.string(),title:z.string(),revision:z.string()}),objectRef:'/featureId',objectLabel:'/title',revision:'/revision'});

export const projectChoices=note.query({"description":"读取当前实例中可关联的项目。","visibility":"private",input:z.object({}).nullable(),output:z.object({items:z.array(z.object({id:z.string(),name:z.string()}))})}, async (ctx, _input) => {
    const state = await ctx.resources.read<any>({ name: 'extension.official-feature-tracker.projects', input: {} });
    if (state.error) throw new Error(state.error);
    if (!state.data) throw new Error('snapshot-not-ready');
    return state.data;
  });

export const summary=note.query({visibility:'public', "description":"读取功能记录的摘要与数据源状态。",input:z.object({}).nullable(),output:summarySchema}, async (ctx, _input) => {
    const result=await ctx.resources.read<any>({name:'extension.official-feature-tracker.summary',input:{}});
    if(result.error)throw new Error(result.error);if(!result.data)throw new Error('snapshot-not-ready');return result.data;
  });

export const diagnostics=note.query({"description":"读取功能台账的数据源诊断。","visibility":"private",input:z.object({}).nullable(),output:z.object({syncing:z.boolean(),runtimeError:z.string().nullable().optional(),nextSyncAt:z.number(),ci:z.record(z.string(),z.unknown())})}, async (ctx, _input) => {
    const value=await ctx.resources.read<any>({name:'extension.official-feature-tracker.diagnostics',input:{}});
    if(value.error)throw new Error(value.error);if(!value.data)throw new Error('snapshot-not-ready');return value.data;
  });

export const view=note.query({"description":"读取功能、合并、检查和部署进展。","visibility":"private",input:z.object({}).nullable(),output:viewSchema}, async (ctx, _input) => {
    const [snapshot, candidateSnapshot] = await Promise.all([
      ctx.resources.read<any>({ name: 'extension.official-feature-tracker.state', input: {} }),
      ctx.resources.read<any>({ name: 'extension.cardgame-content.query', input: { op: 'featureCandidates' } }).catch(() => undefined),
    ]);
    if (snapshot.error) throw new Error(snapshot.error);
    if (!snapshot.data) throw new Error('snapshot-not-ready');
    return projectTracker(snapshot.data, candidateSnapshot?.data?.items ?? []);
  });
export const getFeature=note.query({visibility:'public',description:'Read the complete original feature record and directory.',input:z.object({id:z.string()}),output:getFeatureSchema}, async (ctx, input) => {
    const [record,state] = await Promise.all([
      ctx.resources.read<any>({name:'extension.official-feature-tracker.feature',input}),
      ctx.resources.read<any>({name:'extension.official-feature-tracker.state',input:{}}),
    ]);
    if (record.error || state.error) throw new Error(record.error || state.error);
    if (!record.data || !state.data) throw new Error('snapshot-not-ready: call refreshFeature with this id first');
    return {...record.data,context:state.data.context,existingFeatures:state.data.features.map((feature:any)=>({id:feature.id,title:feature.title,summary:feature.summary,links:feature.links.map((link:any)=>({repo:link.repo,repository:link.repoName,branches:link.branches}))}))};
  });
export const getFeaturePaged=note.query({visibility:'public',description:'Read a bounded feature and directory page; large bodies use featureBody.',
  input:z.object({id:z.string(),existingCursor:z.string().max(4096).optional()}),output:getFeaturePagedSchema}, async (ctx, input) => {
    const value=await ctx.resources.read<any>({name:'extension.official-feature-tracker.record',input});
    if(value.error || !value.data) throw Error(value.error ?? 'snapshot-not-ready');
    return value.data;
  });


const archiveReceiptSchema = z.object({id:z.string(),archived:z.boolean(),title:z.string().optional(),revision:z.string()});
const archiveEventErrorSchema = z.object({message:z.string(),code:z.literal('command-outcome').optional(),executionId:z.string().optional(),
  status:z.enum(['failed','ambiguous','cancelled','completed']).optional(),detailExpired:z.boolean().optional()});
const archiveResultSchema = z.object({accepted:z.boolean(),receipt:z.unknown(),receiptVerified:z.boolean(),event:z.discriminatedUnion('status',[
  z.object({status:z.literal('not-required')}),z.object({status:z.literal('not-published'),reason:z.string()}),z.object({status:z.literal('published'),eventId:z.string()}),
  z.object({status:z.enum(['failed','unconfirmed']),error:archiveEventErrorSchema}),
])});

export const publishArchived=note.mutation({visibility:'private',input:archiveReceiptSchema,output:z.object({id:z.string(),duplicate:z.boolean().optional()})},async(ctx,input)=>
  archived.publish(ctx,{featureId:input.id,title:input.title??input.id,revision:input.revision},{key:`${input.id}:${input.revision}:archived`}));

/** The tracker receipt and the subsequent event publication are separate facts. */
export const setArchiveStatus = note.action({"description":"更新功能的归档标记并发布归档事件。","visibility":"public",input:z.object({id:z.string(),archived:z.boolean()}),output:archiveResultSchema}, async (ctx, input) => {
  const receipt = await ctx.host.extensions.request('official-feature-tracker','archive',input);
  await publishSnapshots(ctx,input.id);
  const checked = archiveReceiptSchema.safeParse(receipt);
  if (!checked.success || checked.data.id !== input.id || checked.data.archived !== input.archived || !checked.data.revision) {
    return {accepted:false,receipt:receipt??null,receiptVerified:false,event:{status:'not-published' as const,reason:'归档请求已受理，但无法核对功能记录修订号'}};
  }
  const committed = checked.data;
  if (!input.archived) return {accepted:true as const,receipt,receiptVerified:true,event:{status:'not-required' as const}};
  try {
    const event = await ctx.runMutation(publishArchived,committed);
    return {accepted:true as const,receipt,receiptVerified:true,event:{status:'published' as const,eventId:event.id}};
  } catch (error) {
    const unconfirmed = isCommandOutcomeError(error) && (error.status === 'ambiguous' || error.status === 'completed' || error.detailExpired);
    return {accepted:true as const,receipt,receiptVerified:true,event:{status:unconfirmed?'unconfirmed' as const:'failed' as const,error:{
      message:error instanceof Error ? error.message : String(error),
      ...(isCommandOutcomeError(error) ? {code:'command-outcome' as const,executionId:error.executionId,status:error.status,detailExpired:error.detailExpired} : {}),
    }}};
  }
});

/** The file commit emits a resource event; no duplicate state mirror is written. */
/** Update the authoritative feature using its current baseRevision. */
export const recordFeature = note.action({"description":"按当前版本保存功能记录。","visibility":"public",input:z.object({id:z.string(),baseRevision:z.string().nullable(),patch:z.strictObject({title:z.string().optional(),summary:z.string().optional(),next:z.string().optional(),body:z.string().optional(),links:z.array(z.strictObject({repo:z.string(),branches:z.array(z.string())})).optional()})}),output:featureReceiptSchema}, async (ctx, input) => {
  const receipt=await ctx.host.extensions.request('official-feature-tracker', 'feature.save', input);
  await publishSnapshots(ctx,input.id);
  return receipt;
});

export const confirmGameCandidate = note.action({"description":"核对候选身份后采用游戏改动。","visibility":"private",input:gameCandidateInputSchema,output:gameAdoptionSchema}, async (ctx, input) => {
  const receipt=await ctx.host.extensions.request('cardgame-content', 'confirmGameCandidate', input);
  await publishSnapshots(ctx);
  return receipt;
});

export const undoGameCandidate = note.action({"description":"核对采用记录后撤销游戏改动。","visibility":"private",input:gameCandidateInputSchema.extend({adoptionId:z.string()}),output:gameAdoptionSchema}, async (ctx, input) => {
  const receipt=await ctx.host.extensions.request('cardgame-content', 'undoGameCandidate', input);
  await publishSnapshots(ctx);
  return receipt;
});

/** The host keeps monitoring alive without retaining an idle note worker. */


export const refresh = note.action({"description":"请求刷新功能台账的数据源。","visibility":"public",idempotent:true,input:z.object({}).nullable(),output:z.object({accepted:z.boolean()})}, async (ctx, _input) => {
  const receipt=await ctx.host.extensions.request('official-feature-tracker','refresh',{});
  await publishSnapshots(ctx);
  return receipt;
});

/** Published snapshots are read-only. Refreshing is an explicit finite action. */
export const snapshotsReady=note.query({visibility:'private',output:z.boolean()},async ctx=>{
  for(const name of ['summary','diagnostics']) if (!(await ctx.resources.read({name:`extension.official-feature-tracker.${name}`,input:{}})).data) return false;
  return true;
});
export const syncSnapshots=note.action({visibility:'private',idempotent:true,input:z.object({onlyIfMissing:z.boolean().optional()})},async(ctx,input)=>{
  if(input.onlyIfMissing && await ctx.runQuery(snapshotsReady)) return;
  for(const name of ['summary','diagnostics']) {
    const value=await ctx.resources.revalidate({name:`extension.official-feature-tracker.${name}`,input:{}});
    if(value.error) throw new Error(value.error);
  }
  // This optional provider is only present when the desktop has game candidates.
  await ctx.resources.revalidate({name:'extension.cardgame-content.query',input:{op:'featureCandidates'}}).catch(()=>undefined);
});
export const refreshFeature=note.action({visibility:'public',idempotent:true,description:'刷新指定功能记录的只读快照，随后调用 getFeature。',input:z.object({id:z.string()})},async(ctx,input)=>{
  await ctx.resources.revalidate({name:'extension.official-feature-tracker.state',input:{}});
  const value=await ctx.resources.revalidate({name:'extension.official-feature-tracker.feature',input});
  if(value.error)throw new Error(value.error);
});
export const triggers=note.triggers([
  {id:'initial-snapshot',on:{type:'install'},run:syncSnapshots,input:{}},
]);

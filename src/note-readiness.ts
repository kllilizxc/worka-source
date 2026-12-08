import type {SkillConnectionSummary} from './skill-connection-model';
import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {createHash} from 'node:crypto';
import {missingBindingNames, missingConfigFields, noteConfigRef} from '@dsh-workbench/runtime/internal';
import type {NoteReadiness,NotePrerequisite,NotePrerequisiteRequest} from '@dsh-workbench/runtime/internal';
import {dependencyKey} from './core/query-dependencies';
import {readableExecutableContract} from './note-capabilities';
import {parseNotePublication,prerequisiteProvider} from './note-publication';
import {readNoteInitialization} from './note-initialization';
import {canonical,type ResourceValue,type ResourceScope} from './resources/types';
import {resolveNoteProviderConnection} from './note-provider-connection';
import {requiredConfigFields} from './note-config';
export interface NoteReadinessCapabilities {
  readonly note: import('./application/queries').WorkbenchQueries['note'];
  readonly core: Pick<import('./core/store').CoreStore, 'dependencies' | 'readRecord' | 'getNote' | 'desktopRunnable' | 'getSession'>;
  readonly skillConnections: Pick<import('./skill-connection-model').SkillConnectionRegistry, 'summaries'>;
  readonly extensions: Pick<import('./extensions').Extensions, 'has' | 'describe'>;
  readonly resources: Pick<import('./resources/registry').ResourceRegistry,'read'>;
  readonly workspaceRoot: string;
}

/** Local owner observation uses the same note identity for reads and invalidation. */
export function noteReadinessScope(workspace:string,noteId:string):ResourceScope {
  return {workspace,access:'owner',noteId,caller:{kind:'user'}};
}

/** Read only declared provider status, in this note's real scope. Configuration is never evidence. */
async function observePrerequisites(app:NoteReadinessCapabilities,noteId:string,requests:readonly NotePrerequisiteRequest[],revalidate:boolean):Promise<NotePrerequisite[]> {
  return Promise.all(requests.map(async request=>{
    const input=(request.input===undefined?{}:request.input) as ResourceValue;
    const provider=prerequisiteProvider(request.name);
    const resource=provider?request.name.slice(`extension.${provider}.`.length):'';
    const base:Pick<NotePrerequisite,'key'|'label'|'request'|'optional'|'initializable'|'connection'>={key:canonical([request.name,input,...(request.connection===undefined?[]:[request.connection])]),label:request.name,request,...(request.optional?{optional:true}:{}),
      initializable:!!provider&&!!app.extensions.describe(provider)?.initializers?.includes(resource)};
    const installed=()=>!!provider&&app.extensions.has(provider);
    const registered=()=>!!provider&&app.extensions.describe(provider)?.resources.includes(resource);
    const missing=()=>({...base,status:'required' as const,message:installed()?`Provider 状态资源 ${request.name} 尚未注册`:`Provider ${provider??request.name} 尚未安装`});
    try {
      const providerConnection=provider?await resolveNoteProviderConnection(app.core,noteId,request.connection,provider):undefined;
      if(providerConnection)base.connection=providerConnection;
      if(!registered())return missing();
      const scope=noteReadinessScope(app.workspaceRoot,noteId);
      const result=await app.resources.read({name:request.name,input},providerConnection
        ? {...scope,providerConnection,caller:{...scope.caller!,providerConnection}} : scope,undefined,revalidate);
      if(result.error)throw new Error(result.error);
      const value=result.data;
      if(!value||typeof value!=='object'||Array.isArray(value)||typeof value.ready!=='boolean')return{...base,status:'unverified' as const,message:`${request.name} 必须返回 ready 布尔值`};
      const executionId=!value.ready&&typeof value.executionId==='string'&&value.executionId.startsWith('command:')?value.executionId:undefined;
      const issue=value.error??value.issue;
      const message=issue&&typeof issue==='object'&&!Array.isArray(issue)&&typeof issue.message==='string'?issue.message:typeof value.message==='string'?value.message:typeof value.phase==='string'?value.phase:undefined;
      const proof=value.verification;
      const detail=proof&&typeof proof==='object'&&!Array.isArray(proof)?proof:undefined;
      const at=typeof value.verifiedAt==='number'?value.verifiedAt:typeof detail?.at==='string'?Date.parse(detail.at):NaN;
      if(providerConnection && (value.ready||typeof value.configured==='boolean'))base.connection={...providerConnection,configured:value.ready||value.configured===true};
      return{...base,...(typeof value.label==='string'?{label:value.label}:{}),status:value.ready?'verified' as const:!executionId&&(value.configured===false||value.joined===false)?'required' as const:'unverified' as const,
        ...(value.recoveryRequired===true?{recoveryRequired:true}:{}),
        ...(executionId?{executionId}:{}),
        ...(value.ready&&Number.isFinite(at)?{verifiedAt:at}:{}),
        ...(value.ready?{verification:typeof detail?.operation==='string'?detail.operation:'所需连接已完成真实读取核验。'}:{}),...(message?{message}:{})};
    }catch(error){return registered()?{...base,status:'unverified' as const,observationUnavailable:true,message:error instanceof Error?error.message:String(error)}:missing();}
  }));
}

/** Read installed definitions and local facts; never connect, initialize or resume a note. */
export async function noteReadiness(app: NoteReadinessCapabilities, noteId: string, relations?: readonly SkillConnectionSummary[],revalidate=false): Promise<NoteReadiness> {
  const {value: note} = await app.note(noteId);
  app.core.dependencies.read(dependencyKey('source', `code:${noteId}`));
  app.core.dependencies.read(dependencyKey('source', 'extensions'));
  const config = await app.core.readRecord<Record<string, unknown>>('states', noteConfigRef(noteId));
  const directory = typeof note.activeDirectory === 'string' ? note.activeDirectory : undefined;
  let capabilities: string[] = [], onboarding: NoteReadiness['onboarding'],prerequisites:NotePrerequisiteRequest[]=[];
  if (directory) {
    try {
      const source = JSON.parse(await readFile(resolve(directory, 'worka-source.json'), 'utf8'));
      capabilities = source.capabilities ?? [];
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    // An unpublished draft may not have distribution metadata yet.
    try {
      const publication=parseNotePublication(JSON.parse(await readFile(resolve(directory,'worka-note.json'),'utf8')));
      onboarding=publication.onboarding;prerequisites=publication.prerequisites??[];
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  const contract = readableExecutableContract(note);
  const declaredBindings = contract?.model?.bindings;
  if (declaredBindings) {
    const capSet = new Set(capabilities);
    for (const b of Object.values(declaredBindings)) {
      if (b.kind !== 'service') continue;
      capSet.add(b.service);
      if (b.statusResource && !prerequisites.some(p => p.name === b.statusResource && p.connection === b.connection)) {
        prerequisites = [...prerequisites, {
          name: b.statusResource,
          ...(b.connection ? { connection: b.connection } : {}),
          ...(b.optional ? { optional: true as const } : {}),
        }];
      }
    }
    capabilities = [...capSet];
  }
  const missingBindings = missingBindingNames(declaredBindings, config?.value);
  const requiredFields = requiredConfigFields(note);
  const related=(relations ?? await app.skillConnections.summaries(note.desktopId)).filter(relation=>relation.nodeIds.includes(noteId));
  const facts = {
    hasRequiredSetup: requiredFields.length > 0 || prerequisites.some(item => !item.optional),
    initializationFingerprint:createHash('sha256').update(canonical({
      config:(config?.value??{}) as ResourceValue,
      requiredConfig:[...requiredFields].sort(),
      capabilities:[...capabilities].sort(),
      prerequisites:prerequisites.map(request=>canonical([request.name,request.input??{},...(request.optional===true?[true]:[]),...(request.connection===undefined?[]:[request.connection])])).sort(),
    })).digest('hex'),
    missingConfig: missingConfigFields(config?.value, requiredFields),
    missingCapabilities: capabilities.filter(name => !app.extensions.has(name)),
    ...(declaredBindings ? { bindings: declaredBindings, missingBindings } : {}),
    prerequisites:await observePrerequisites(app,noteId,prerequisites,revalidate),
  };
  return {
    relations: related,
    noteId, name: note.name,
    ...facts,
    initialization: await readNoteInitialization(app, noteId, facts, note.desktopId),
    paused: !!note.followingPaused,
    desktopPaused: !await app.core.desktopRunnable(note.desktopId),
    ...(onboarding ? {onboarding} : {}),
  };
}

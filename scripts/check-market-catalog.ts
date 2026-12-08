/** Read-only catalog audit. Published workers run only in a networkless container. */
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { spawn, execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile, stat, realpath } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { parse } from 'acorn';
import { init as initLexer, parse as parseModule } from 'es-module-lexer';
import { buildNoteRuntime } from './build-note-runtime';
import { createRequire } from 'node:module';
import { satisfies } from 'semver';
import { NOTE_RUNTIME_MODULES } from '../src/note-runtime-contract';
import { parseExecutableContract } from '../src/note-capabilities';
import { GitHubRepositories, type RepositoryCheckout } from '../src/github-repository';
import { MARKET_CATALOG_BYTES, MARKET_CATALOG_URL, parseCatalog } from '../src/market/catalog';
import { readPublishedArtifact } from '../src/runtime/published-artifact';
import { readNotePublication } from '../src/note-publication';
import * as desktopExtension from '../src/desktop-extension-publication';
import { validateTemplate } from '../src/desktop-template';
import { contained } from '../src/git-source';
import { deriveHostRequirements } from '../src/host-requirements';

import { trustedMarketOrigin, pinnedMarketSource } from './market-source';
import { nodeRuntimeTarget } from './node-runtime-target';

export type CheckResult = { status: 'passed' | 'failed'; error?: string };
type AuditSource = {repository:string; path:string; commit:string; requestedRef?:string};
export type NoteCheck = { path: string; source?:AuditSource; packageAbi?:number; workerAbi?:number; checks: Record<'package' | 'worker' | 'view' | 'providers', CheckResult> };
export type CatalogCheckItem = { id: string; source?:AuditSource; status: 'passed' | 'failed'; error?: string; expectedNotePaths:string[]; notes: NoteCheck[] };
export type CatalogCheckManifest = { schemaVersion: 1; hostCommit: string; sdkSurfaceHash: string; catalog: { source: string; sha256: string; etag?: string }; items: CatalogCheckItem[]; finalizationEvidence?: { cleanHost: true } };

/** The checker, worker, SDK and provider inventory are all loaded from this checkout. */
export function catalogHostState(root = resolve(import.meta.dir, '..')): {commit:string; clean:boolean} {
  try {
    const commit=execFileSync('git',['rev-parse','HEAD'],{cwd:root,encoding:'utf8'}).trim();
    const status=execFileSync('git',['status','--porcelain','--untracked-files=all'],{cwd:root,encoding:'utf8'});
    return {commit,clean:/^[a-f0-9]{40}$/.test(commit) && !status.trim()};
  } catch {return {commit:'unknown',clean:false};}
}

const loadedHostState=catalogHostState();

/** Mark a clean checkout without the JavaScript testing seams; this is not an environment attestation. */
export function catalogFinalizationEvidence(before:ReturnType<typeof catalogHostState>, after:ReturnType<typeof catalogHostState>, options:CatalogCheckOptions, loaded=before): {cleanHost:true}|undefined {
  if (loaded.clean && before.clean && after.clean && loaded.commit===before.commit && before.commit===after.commit && !options.describe && !options.fetch && !options.checkout) return {cleanHost:true};
}
const ok = (): CheckResult => ({status:'passed'});
const failed = (error:unknown): CheckResult => ({status:'failed',error:(error instanceof Error ? error.message : String(error)).slice(0,2048)});
const check = async (run:()=>Promise<void>):Promise<CheckResult> => {try {await run(); return ok();} catch(error) {return failed(error);}};
const fail = (message:string):never => {throw new Error(message);};
/** Baseline hosts may predate resource declarations; leave them unverifiable. */
async function inspectProvider(directory:string,target:import('../src/runtime/prebuilt-dependencies').RuntimeTarget) {
  const inspected = typeof desktopExtension.inspectDesktopExtension === 'function'
    ? await desktopExtension.inspectDesktopExtension(directory,target)
    : {receipt:await desktopExtension.readDesktopExtension(directory,target)};
  return {...inspected.receipt, ...('resources' in inspected ? {resources:inspected.resources} : {})};
}
const IMAGE = 'node:24.14.1-alpine@sha256:8510330d3eb72c804231a834b1a8ebb55cb3796c3e4431297a24d246b8add4d5';

/** A failed baseline is informational; a previously passing, removed or failing item is a regression. */
export function catalogRegressions(current:CatalogCheckManifest, baseline?:CatalogCheckManifest):string[] {
  if (!baseline) return current.items.filter(item=>item.status==='failed').map(item=>item.id);
  if (baseline.schemaVersion!==1 || !Array.isArray(baseline.items)) throw new Error('Invalid baseline manifest');
  const rows = new Map(current.items.map(item=>[item.id,item]));
  return baseline.items.filter(item=>item.status==='passed' && rows.get(item.id)?.status!=='passed').map(item=>item.id);
}

/** Examine actual named ESM bindings without executing a published view bundle. */
export async function checkViewImports(directory:string, files:Record<string,string>, exports:Record<string,readonly string[]>) {
  for (const name of Object.keys(files).filter(name=>!name.startsWith('node_modules/') && /\.(?:mjs|js)$/.test(name) && name !== 'actions.mjs')) {
    const path=resolve(directory,'worka-prebuilt',name), text=await readFile(path,'utf8');
    let ast:any; try { ast=parse(text,{ecmaVersion:'latest',sourceType:'module'}); } catch { throw new Error(`Invalid view module ${name}`); }
    const visit=(node:any) => {
      if ((node.type==='ImportDeclaration' || node.type==='ExportNamedDeclaration' || node.type==='ExportAllDeclaration') && typeof node.source?.value==='string') {
        const module=node.source.value;
        if (Object.hasOwn(NOTE_RUNTIME_MODULES,module)) {
          const available=exports[module] ?? fail(`Missing host module ${module}`);
          for(const specifier of node.specifiers ?? []) {
            if(specifier.type==='ImportNamespaceSpecifier') continue;
            const imported=specifier.type==='ImportDefaultSpecifier' ? 'default' : specifier.imported?.name ?? specifier.imported?.value ?? specifier.local?.name;
            if(typeof imported==='string' && !available.includes(imported)) fail(`${name}: ${module} has no export ${imported}`);
          }
        }
      }
      for(const value of Object.values(node)) {
        if(Array.isArray(value)) value.forEach(child=>{if(child && typeof child==='object')visit(child);});
        else if(value && typeof value==='object')visit(value);
      }
    };
    visit(ast);
  }
}

/** Start the same worker entry and describe RPC as activation, confined by Docker. */
async function isolatedDescribe(modulePath:string, workerPath:string):Promise<unknown> {
  if (modulePath.includes(',') || workerPath.includes(',')) throw new Error('Invalid container mount path');
  if(process.platform==='darwin' && !process.env.WORKA_CATALOG_DOCKER) return seatbeltDescribe(modulePath,workerPath);
  const name='worka-catalog-'+randomUUID();
  const docker=process.env.WORKA_CATALOG_DOCKER ?? 'docker';
  const args=['run','--pull=never','--rm','--name',name,'--network','none','--read-only','--cap-drop','ALL','--security-opt','no-new-privileges','--pids-limit','64','--memory','256m','--cpus','1','--user','65534:65534','-i',
    '--mount',`type=bind,src=${workerPath},dst=/work/worker.mjs,readonly`,
    '--mount',`type=bind,src=${modulePath},dst=/work/actions.mjs,readonly`,IMAGE,
    'node','--experimental-vm-modules','--max-old-space-size=128','--stack-size=512','--no-addons','--disallow-code-generation-from-strings',
    '/work/worker.mjs','--module','/work/actions.mjs','--note-id','catalog-check','--version','catalog-check','--max-frame-bytes','8388608'];
  // Do not pass credentials or the parent environment to the worker or Docker CLI.
  const environment={PATH:process.env.PATH ?? '/usr/bin:/bin',HOME:tmpdir(),DOCKER_CONFIG:resolve(tmpdir(),'worka-catalog-no-config')};
  const child=spawn(docker,args,{env:environment,stdio:['pipe','pipe','pipe']});
  let stdout='',stderr='';
  const timeout=setTimeout(()=>child.kill('SIGKILL'),30_000);
  try {
    const response=await new Promise<any>((done,reject)=>{
      child.on('error',()=>reject(new Error('Catalog worker isolation unavailable: Docker is required')));
      child.stderr.on('data',(chunk:Buffer)=>{stderr=(stderr+chunk.toString()).slice(-4096);});
      child.stdout.on('data',(chunk:Buffer)=>{
        stdout+=chunk.toString(); if(Buffer.byteLength(stdout)>8*1024*1024){reject(new Error('Worker response exceeds budget'));child.kill('SIGKILL');return;}
        const end=stdout.indexOf('\n'); if(end<0)return;
        try {const value=JSON.parse(stdout.slice(0,end)); if(value.type!=='response'||value.id!=='describe')throw new Error('Invalid worker response'); value.error ? reject(new Error(value.error.message)) : done(value.result);}catch(error){reject(error);}
      });
      child.on('close',code=>reject(new Error(`Isolated worker exited ${code}: ${stderr.slice(-1024)}`)));
      child.stdin.write(JSON.stringify({type:'request',id:'describe',method:'describe'})+'\n');
    });
    return response;
  } finally {
    clearTimeout(timeout); child.kill('SIGKILL');
    // Killing the client alone can leave a daemon-managed container behind.
    try {execFileSync(docker,['rm','-f',name],{env:environment,stdio:'ignore',timeout:5000});} catch {}
  }
}

/** Restrict data access while permitting Node to traverse its literal parent paths. */
export function catalogSeatbeltProfile(node:string,modulePath:string,workerPath:string):string {
  const paths=new Set<string>(['/']);
  for(const path of [node,modulePath,workerPath]) for(let current=path; current!=='/'; current=dirname(current))paths.add(current);
  const literals=[...paths].map(path=>`(literal ${JSON.stringify(path)})`).join(' ');
  return `(version 1) (allow default) (deny network*) (deny file-write*) (deny file-read-data) (deny process-exec)
    (allow process-exec (literal ${JSON.stringify(node)}))
    (allow file-read-data ${literals} (subpath "/System") (subpath "/usr/lib") (literal "/dev/null") (literal "/dev/random") (literal "/dev/urandom"))`;
}

/** macOS sandbox: no network, no file writes, and no data reads except the
 * immutable worker, note bundle, node executable and required system libraries. */
async function seatbeltDescribe(modulePath:string, workerPath:string):Promise<unknown> {
  modulePath=await realpath(modulePath); workerPath=await realpath(workerPath);
  const node=await realpath(Bun.which(process.env.WORKA_VALIDATION_NODE ?? 'node') ?? fail('Catalog worker isolation unavailable: managed Node is required'));
  const profile=catalogSeatbeltProfile(node,modulePath,workerPath);
  const child=spawn('/usr/bin/sandbox-exec',['-p',profile,node,'--experimental-vm-modules','--max-old-space-size=128','--stack-size=512','--no-addons','--disallow-code-generation-from-strings',workerPath,'--module',modulePath,'--note-id','catalog-check','--version','catalog-check','--max-frame-bytes','8388608'],{cwd:'/',env:{PATH:'/usr/bin:/bin',HOME:'/nonexistent',NODE_OPTIONS:''},stdio:['pipe','pipe','pipe']});
  let stdout='',stderr=''; const timer=setTimeout(()=>child.kill('SIGKILL'),30_000);
  try {
    return await new Promise((done,reject)=>{
      child.on('error',()=>reject(new Error('Catalog worker isolation unavailable: Seatbelt is required')));
      child.stderr.on('data',(chunk:Buffer)=>{stderr=(stderr+chunk.toString()).slice(-4096);});
      child.stdout.on('data',(chunk:Buffer)=>{
        stdout+=chunk.toString();if(Buffer.byteLength(stdout)>8*1024*1024){child.kill('SIGKILL');reject(new Error('Worker response exceeds budget'));return;}
        const end=stdout.indexOf('\n');if(end<0)return;
        try{const value=JSON.parse(stdout.slice(0,end));if(value.type!=='response'||value.id!=='describe')throw new Error('Invalid worker response');value.error?reject(new Error(value.error.message)):done(value.result);}catch(error){reject(error);}
      });
      child.on('close',code=>reject(new Error(`Isolated worker exited ${code}: ${stderr.slice(-1024)}`)));
      child.stdin.write(JSON.stringify({type:'request',id:'describe',method:'describe'})+'\n');
    });
  } finally {clearTimeout(timer);child.kill('SIGKILL');}
}

/** Actual host exports, including third-party modules exposed in the import map. */
export async function runtimeExportsAndHash() {
  const require=createRequire(import.meta.url), contracts=await import('../sdk/runtime/src/contracts');
  const abi=contracts.NOTE_CAPABILITY_ABI;
  const modules:Record<string,string[]>={}, exports:Record<string,readonly string[]>={};
  const scratch=await mkdtemp(resolve(tmpdir(),'worka-surface-'));
  try {
    // Inspect the production-built facades, not the development Node modules.
    await buildNoteRuntime(resolve(import.meta.dir,'..'),scratch);
    const current=JSON.parse(await readFile(resolve(scratch,'note-runtime/current.json'),'utf8')) as {version:string};
    await initLexer;
    for(const [module,file] of Object.entries(NOTE_RUNTIME_MODULES).sort(([a],[b])=>a.localeCompare(b))) {
      const source=await readFile(resolve(scratch,'note-runtime',current.version,file),'utf8');
      const [,names]=parseModule(source);
      const keys=names.map(name=>name.n).sort();exports[module]=keys;
      if(module.startsWith('@dsh-workbench/'))modules[module]=keys.filter(key=>key!=='default' && key!=='__esModule');
    }
  } finally {await rm(scratch,{recursive:true,force:true});}
  const majors:Record<string,number>={};
  for(const name of ['react','react-router','radix-ui','recharts','zod']) {
    const version=(require(`${name}/package.json`) as {version:string}).version;
    const match=/^(\d+)\./.exec(version); if(!match)throw new Error(`Cannot read major version of ${name}`);
    majors[name]=Number(match[1]);
  }
  const sdk={abi,modules,majors};
  return {exports, hash:createHash('sha256').update(JSON.stringify({sdk,modules:exports})).digest('hex')};
}

/** Inspect the actual default bundled registration with inert host ports.
 * Run in a separate process with replay enabled: no user data, service startup,
 * environment credentials, subscriptions, or provider methods are accessed. */
export async function bundledProviderInventory(dataRoot:string):Promise<Map<string,string[]>> {
  const root=resolve(import.meta.dir,'..');
  const entry=resolve(root,'plugins/bundled.ts');
  const program=`
    globalThis.fetch=()=>{throw Error('Inventory attempted a network request');};
    const {installBundledExtensions}=await import(${JSON.stringify(entry)});
    const providers=new Map();
    const release=()=>async()=>{};
    const reject=()=>{throw Error('Inventory attempted to use an unavailable host service');};
    const ports=Object.fromEntries(['tasks','preview','initialState','memoryReader','presentation','discovery'].map(name=>[name,{register:release}]));
    const host={
      dataRoot:${JSON.stringify(dataRoot)},runtime:{},notePorts:ports,
      app:{core:{subscribe:()=>()=>{}},note:reject,records:()=>({}),dispatch:reject,requireEngine:reject},
      skillRecipes:{register:release},actionReviews:{register:release},
      register:async(name,provider)=>{
        if(providers.has(name))throw Error('Duplicate bundled provider: '+name);
        providers.set(name,Object.keys(provider.resources??{}).sort());
        return async()=>{await provider.beginClose?.();await provider.close?.();};
      },
    };
    const dispose=await installBundledExtensions(host,${JSON.stringify(root)},{},error=>{throw error});
    await dispose();
    process.stdout.write(JSON.stringify([...providers.entries()]));
  `;
  const child=Bun.spawn([process.execPath,'-e',program],{cwd:root,env:{PATH:process.env.PATH??'/usr/bin:/bin',HOME:dataRoot,TMPDIR:dataRoot,NODE_OPTIONS:'',WORKA_REPLAY:'1'},stdout:'pipe',stderr:'pipe'});
  const timer=setTimeout(()=>child.kill(),15_000);
  try {
    const [code,out,err]=await Promise.all([child.exited,new Response(child.stdout).text(),new Response(child.stderr).text()]);
    if(code!==0)throw new Error(`Bundled provider registration inventory failed: ${err.slice(-2048)}`);
    const entries=JSON.parse(out);
    if(!Array.isArray(entries) || entries.some(item=>!Array.isArray(item)||typeof item[0]!=='string'||!Array.isArray(item[1])||item[1].some((name:unknown)=>typeof name!=='string'))) throw new Error('Invalid bundled provider inventory');
    return new Map<string,string[]>(entries);
  } finally {clearTimeout(timer);child.kill();}
}

export interface CatalogCheckOptions {
  source:string; output:string; baseline?:CatalogCheckManifest; origin?:string; token?:string;
  /** Original public URL/ETag when the caller supplies pinned catalog bytes in a file. */
  catalogSource?:string; catalogEtag?:string;
  fetch?:typeof fetch;
  /** Additional exact HTTPS origins for source archives, configured independently of releases. */
  archiveOrigins?:string[];
  checkout?: RepositoryCheckout;
  /** Test seam; production CLI always uses the confined worker. */
  describe?:(path:string)=>Promise<unknown>;
}
export async function checkCatalog(options:CatalogCheckOptions):Promise<{manifest:CatalogCheckManifest;regressions:string[]}> {
  const hostBefore=catalogHostState();
  const site=trustedMarketOrigin(options.origin), origins=site==='https://github.com'?[]:[site];
  const request=options.fetch ?? fetch;
  const checkout = options.checkout ?? new GitHubRepositories({
    hosts:async()=>[{origin:site,clientId:'audit',archiveOrigins:options.archiveOrigins ?? (site==='https://github.com' ? ['https://codeload.github.com'] : [site])}],
    credentials:{resolve:async()=>options.token ? {value:options.token} : undefined,set:async()=>{throw new Error('Catalog audit cannot write credentials');}},
    fetch:request,
  }).checkoutPackage;
  const authFetch=(async (input:Parameters<typeof fetch>[0],init:RequestInit={})=>{
    const url=new URL(String(input)), headers=new Headers(init.headers);
    if(options.token && url.origin===site && site!=='https://github.com') headers.set('authorization',`Bearer ${options.token}`);
    if(url.origin===site && /^\/api\/v3\/repos\/[^/]+\/[^/]+\/contents\//.test(url.pathname)) headers.set('accept','application/vnd.github.raw+json');
    return request(input,{...init,headers,redirect:'manual'});
  }) as typeof fetch;
  let text:string,etag:string|undefined;
  if(options.catalogSource) {
    const original=new URL(options.catalogSource);
    if(original.protocol!=='https:' || !['https://github.com','https://raw.githubusercontent.com',site].includes(original.origin) || original.username || original.password || [...original.searchParams.keys()].some(key=>/token|secret|password|authorization|key/i.test(key))) throw new Error('Untrusted catalog identity or credential in URL');
  }
  if(options.catalogEtag && (options.catalogEtag.length>512 || /[\x00-\x1f\x7f]/.test(options.catalogEtag))) throw new Error('Invalid catalog ETag');
  if (/^https:\/\//.test(options.source)) {
    const u=new URL(options.source); if(!['https://github.com','https://raw.githubusercontent.com',site].includes(u.origin)||u.username||u.password || [...u.searchParams.keys()].some(key=>/token|secret|password|authorization|key/i.test(key))) throw new Error('Untrusted catalog origin or credential in URL');
    const response=await authFetch(u.href,{redirect:'manual',signal:AbortSignal.timeout(30_000)});
    if(!response.ok)throw new Error(`Catalog fetch failed (${response.status})`);
    etag=response.headers.get('etag') ?? undefined;
    if(!response.body) throw new Error('Catalog response is empty');
    const chunks:Uint8Array[]=[];let bytes=0;
    for await(const chunk of response.body) { bytes+=chunk.length; if(bytes>MARKET_CATALOG_BYTES)throw new Error('Catalog exceeds size limit'); chunks.push(chunk); }
    text=Buffer.concat(chunks).toString('utf8');
  } else { if((await stat(options.source)).size>MARKET_CATALOG_BYTES)throw new Error('Catalog exceeds size limit'); text=await readFile(options.source,'utf8'); }
  if(!text.trim()) throw new Error('Catalog is empty');
  const rows=parseCatalog(text,MARKET_CATALOG_URL,origins,error=>{throw error;}).entries, {exports,hash:surfaceHash}=await runtimeExportsAndHash();
  // Inspect the backend Node itself; Bun's ABI is not a desktop target.
  const target = await nodeRuntimeTarget();
  const manifest:CatalogCheckManifest={schemaVersion:1,hostCommit:hostBefore.commit,sdkSurfaceHash:surfaceHash,catalog:{source:options.catalogSource??options.source,sha256:createHash('sha256').update(text).digest('hex'),...((options.catalogEtag??etag)?{etag:options.catalogEtag??etag}:{})},items:[]};
  const cache=await mkdtemp(resolve(tmpdir(),'worka-catalog-audit-'));
  let workerPath:string|undefined;
  let bundled = new Map<string,string[]>();
  try {
    bundled=await bundledProviderInventory(cache);
    if(!options.describe) {
      const build=await Bun.build({entrypoints:[resolve(import.meta.dir,'../src/worker-entry.ts')],target:'node',outdir:cache,naming:'worker.mjs'});
      if(!build.success) throw new Error('Could not build current Worka worker');
      workerPath=resolve(cache,'worker.mjs'); await chmod(cache,0o755); await chmod(workerPath,0o644);
      // A broken sandbox is infrastructure failure, not a pre-existing market
      // defect. Otherwise two broken runs could incorrectly pass a baseline diff.
      const preflight=resolve(cache,'preflight.mjs');
      const abi=(await import('../sdk/runtime/src/contracts')).NOTE_CAPABILITY_ABI;
      await writeFile(preflight,`export const workaSandboxABI=3; export async function dispatch(request) { if (request.method !== 'describe') throw Error('unexpected'); return ${JSON.stringify({schemaVersion:abi,actions:[],queries:[],events:[],model:{},update:{dataVersion:'preflight',checks:[]}})}; }`);
      await chmod(preflight,0o644);
      try {
        const probe:any=await isolatedDescribe(preflight,workerPath);
        parseExecutableContract(probe);
      } catch(error) {throw new Error(`Catalog worker isolation preflight failed: ${error instanceof Error ? error.message : String(error)}`);}
    }
    for(const row of rows) {
      const item:CatalogCheckItem={id:row.id,status:'failed',expectedNotePaths:[],notes:[]}; manifest.items.push(item);
      const stage=await mkdtemp(resolve(cache,'listing-'));
      const readPackage = async (repository:string,path:string,ref?:string) => {
        const dest=await mkdtemp(resolve(stage,'repo-'));
        const result=await checkout(repository,dest,ref,undefined,undefined,path);
        return {directory:result.root,source:{repository,path,commit:result.source.commit,...(ref ? {requestedRef:ref} : {})}};
      };
      try {
        const pkg=await readPackage(row.repository,row.path);
        item.source=pkg.source;
        const root=pkg.directory;
        await chmod(root,0o755);
        const embedded: {path:string; directory:string; source?:AuditSource}[]=[];
        const extensions:Awaited<ReturnType<typeof inspectProvider>>[]=[];
        if(row.kind==='note')embedded.push({path:'.',directory:root});
        else {
          const desktop=validateTemplate(JSON.parse(await readFile(await contained(root,'desktop.json'),'utf8')));
          for(const ext of desktop.extensions??[]) extensions.push(await inspectProvider(await contained(root,ext.path),target));
          for(const note of desktop.notes) if(note.source) {
            if(note.source.repository) embedded.push({path:note.key,...await readPackage(note.source.repository,note.source.path,note.source.ref)});
            else embedded.push({path:note.key,directory:await contained(root,note.source.path)});
          }
        }
        item.expectedNotePaths=embedded.map(member=>member.path);
        for(const member of embedded) {
          const record:NoteCheck={path:member.path,...(member.source ? {source:member.source} : {}),checks:{package:ok(),worker:ok(),view:ok(),providers:ok()}}; item.notes.push(record);
          let artifact:Awaited<ReturnType<typeof readPublishedArtifact>>|undefined;
          record.checks.package=await check(async()=>{artifact=await readPublishedArtifact(member.directory,target);record.packageAbi=artifact.capabilityAbi;});
          if(!artifact){record.checks.worker=record.checks.view=record.checks.providers=failed('Package verification failed');continue;}
          record.checks.worker=await check(async()=>{
            if(!artifact!.actionsEntry)throw new Error('Published worker is missing');
            const path=resolve(member.directory,'worka-prebuilt',artifact!.actionsEntry);
            const description:any=options.describe ? await options.describe(path) : await isolatedDescribe(path,workerPath!);
            if(typeof description?.schemaVersion==='number') record.workerAbi=description.schemaVersion;
            if(record.workerAbi!==record.packageAbi) throw new Error('Worker ABI does not match published artifact ABI');
            parseExecutableContract(description);
          });
          record.checks.view=await check(()=>checkViewImports(member.directory,artifact!.files,exports));
          record.checks.providers=await check(async()=>{
            const def=await readNotePublication(member.directory);
            const actual=await deriveHostRequirements(resolve(member.directory,'worka-prebuilt'),artifact!.hostRequirements?.capabilities,def.prerequisites?.map(x=>x.name));
            const providers=[...extensions];
            for(const [name,dep] of Object.entries(def.providers??{})) {
              const found=extensions.find(ext=>ext.packageName===name && satisfies(ext.version,dep.range));
              if(found)continue;
              const dir=await mkdtemp(resolve(cache,'provider-'));
              try {await pinnedMarketSource(dep.source,dir,request,{origin:site,token:options.token,archiveOrigins:options.archiveOrigins});const ext=await inspectProvider(dir,target);if(ext.packageName!==name||!satisfies(ext.version,dep.range))throw new Error(`Provider ${name} identity or version mismatch`);providers.push(ext);} finally {await rm(dir,{recursive:true,force:true});}
            }
            const missing=actual?.capabilities.filter(name=>!bundled.has(name) && !providers.some(provider=>provider.capabilities.includes(name)))??[];
            if(missing.length) throw new Error(`Unresolved provider capabilities: ${missing.join(', ')}`);
            // Builtins are inspected from the host. External resources are an author claim
            // bound to the verified receipt and package, not proof of runtime registration.
            const unverifiable=actual?.resources.filter(resource=>{
              const [,provider,...path]=resource.split('.');
              return !bundled.get(provider!)?.includes(path.join('.'))
                && !providers.some(candidate=>candidate.capabilities.includes(provider!) && candidate.resources?.includes(resource));
            })??[];
            if(unverifiable.length) throw new Error(`Provider resource exports cannot be verified from frozen receipts: ${unverifiable.join(', ')}`);
          });
        }
        if(!item.notes.length)throw new Error('No executable note');
        item.status=item.notes.every(note=>Object.values(note.checks).every(result=>result.status==='passed'))?'passed':'failed';
      } catch(error) {item.error=failed(error).error;}
      finally {await rm(stage,{recursive:true,force:true});}
    }
  } finally {await rm(cache,{recursive:true,force:true});}
  const evidence=catalogFinalizationEvidence(hostBefore,catalogHostState(),options,loadedHostState);
  if(evidence)manifest.finalizationEvidence=evidence;
  const regressions=catalogRegressions(manifest,options.baseline); await mkdir(options.output,{recursive:true});
  await writeFile(resolve(options.output,'manifest.json'),JSON.stringify(manifest,null,2)+'\n');
  await writeFile(resolve(options.output,'summary.md'),`# Market catalog check\n\n${manifest.items.filter(x=>x.status==='passed').length}/${manifest.items.length} items passed; ${regressions.length} failing items under the selected policy.\n\n`+manifest.items.filter(x=>x.status==='failed').map(x=>`- ${x.id}: ${x.error??x.notes.flatMap(n=>Object.entries(n.checks).filter(([,c])=>c.status==='failed').map(([name,c])=>`${n.path} ${name}: ${c.error}`)).join('; ')}`).join('\n')+'\n');
  return {manifest,regressions};
}

if (import.meta.main) {
  const [source,output] = process.argv.slice(2);
  if (!source || !output) throw new Error('Usage: bun scripts/check-market-catalog.ts <catalog URL or file> <output directory>');
  const {regressions} = await checkCatalog({source,output,origin:process.env.WORKA_MARKET_CI_ORIGIN,token:process.env.WORKA_MARKET_CI_TOKEN});
  if (regressions.length) process.exitCode=1;
}

import {execFileSync} from 'node:child_process';
import {existsSync,realpathSync} from 'node:fs';
import {createRequire} from 'node:module';
import {dirname,join,resolve} from 'node:path';

/** The selected checkout and its DSH entry must resolve from the same installation. */
export function nativeDshEntry(runtimeRoot:string):string {
  const require=createRequire(resolve(runtimeRoot,'package.json'));
  const entry=join(dirname(require.resolve('@deepseek-ai/dsh/package.json')),'lib/bin.js');
  if(!existsSync(entry))throw Error(`所选运行时没有 DSH 入口：${entry}`);
  return realpathSync(entry);
}

export interface NativeToolIdentity {
  ok:boolean;
  entry:string;
  profileDir:string;
  agentLoopModule:string;
  toolsModule:string;
  agentLoopToolsModule:string;
  schedulerShared:boolean;
  schedulerReady:boolean;
  error?:string;
}

/** Audit actual Node profile interception, rather than plain require.resolve. No model or saved state is used. */
export function auditNativeToolIdentity(node:string,entry:string,profileDir?:string):NativeToolIdentity {
  const probe=String.raw`
    const {createRequire}=require('node:module');
    const {dirname,join}=require('node:path');
    const {pathToFileURL}=require('node:url');
    const [entry,configuredProfile]=JSON.parse(process.argv[1]);
    const result={ok:false,entry};
    (async()=>{
      const runtimeRequire=createRequire(entry);
      const load=name=>import(pathToFileURL(runtimeRequire.resolve(name)).href);
      const boot=await load('@deepseek-ai/dsh-app-boot');
      const {Context}=await load('@deepseek-ai/cordis');
      const {ModuleLoader}=await load('@deepseek-ai/cordis-plugin-loader');
      const anchor=runtimeRequire.resolve('@deepseek-ai/dsh/package.json');
      const profile=configuredProfile?boot.loadProfileDirectory('dsh',configuredProfile,anchor):boot.loadProfile('dsh','web',anchor);
      const resolution=await boot.createRuntimeResolution({installAnchor:anchor,profile});
      result.profileDir=profile.dir;
      const ctx=new Context();
      await ctx.plugin(boot.PluginPackages,{resolution});
      try{
        const loader=ModuleLoader.fromInternal();
        if(!loader)throw Error('Node profile resolver unavailable');
        const parent=pathToFileURL(join(profile.dir,'cordis.yml')).href;
        const resolveModule=(parent,specifier)=>(loader.version==='v2'?loader.resolveSync(parent,{specifier,attributes:{}}):loader.resolveSync(specifier,parent,{})).url;
        result.agentLoopModule=resolveModule(parent,'@deepseek-ai/dsh-agent-loop');
        result.toolsModule=resolveModule(parent,'@deepseek-ai/dsh-tools');
        result.agentLoopToolsModule=resolveModule(result.agentLoopModule,'@deepseek-ai/dsh-tools');
        const tools=await loader.import('@deepseek-ai/dsh-tools',parent,{});
        const loopTools=await loader.import('@deepseek-ai/dsh-tools',result.agentLoopModule,{});
        result.schedulerShared=tools.TOOL_RUNTIME_SCHEDULER===loopTools.TOOL_RUNTIME_SCHEDULER;
        if(!result.schedulerShared)throw Error('AgentLoop and Tools resolve distinct scheduler identities');
        const prompt=await loader.import('@deepseek-ai/dsh-system-prompt',parent,{});
        await ctx.plugin(prompt.default);
        await ctx.plugin(tools.default,{mode:'native',maxParallelSubCalls:10});
        result.schedulerReady=typeof ctx.tools[loopTools.TOOL_RUNTIME_SCHEDULER]?.prepare==='function';
        if(!result.schedulerReady)throw Error('Native Tools scheduler is unavailable');
        result.ok=true;
      }finally{await ctx.fiber.dispose();}
    })().catch(error=>{result.error=error.message;}).finally(()=>process.stdout.write(JSON.stringify(result)));
  `;
  const timeout = process.platform === 'win32' ? 75_000 : 20_000;
  return JSON.parse(execFileSync(node,['-e',probe,JSON.stringify([realpathSync(entry),profileDir])],{encoding:'utf8',timeout}));
}

export function assertNativeToolIdentity(node:string,entry:string,profileDir?:string):NativeToolIdentity {
  const result=auditNativeToolIdentity(node,entry,profileDir);
  if(!result.ok)throw Error(`原生工具运行时身份检查失败：${result.error}。Tools：${result.toolsModule}；AgentLoop 使用：${result.agentLoopToolsModule}。请使用所选运行时同一安装的 DSH 入口；现有宿主未停止。`);
  return result;
}

import { createHash, randomUUID } from 'node:crypto';
import { link, lstat, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { parse as parseYaml } from 'yaml';
import { loadConfig, parseFeature } from './core';
import { withFeature } from './register';

const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const fields = ['title', 'summary', 'next', 'body', 'links'];
function object(value: any): value is Record<string, any> { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function keys(value: Record<string, any>, allowed: string[]) { if (Object.keys(value).some(k => !allowed.includes(k))) throw Error('不支持的功能记录字段'); }
function idOf(value: any): string {
  if (typeof value !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,127}$/i.test(value)) throw Error('无效的 feature id');
  return value;
}
async function read(file: string) {
  const info = await lstat(file).catch((e: NodeJS.ErrnoException) => { if(e.code==='ENOENT')return null; throw e; });
  if (!info) return null;
  if (!info.isFile()) throw Error('功能记录必须是普通文件');
  const text = await readFile(file, 'utf8');
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)([\s\S]*)$/.exec(text);
  if (!match) throw Error('功能记录格式无效');
  return { text, meta: parseYaml(match[1]!) as Record<string, any>, body: match[2]! };
}
function result(id: string, text: string, meta: Record<string, any>, body: string, changed = false) {
  return { id, revision: digest(text), registered: true, changed,
    record: { ...(meta.execution?{execution:meta.execution}:{}), id, title: meta.title, summary: meta.summary ?? '', next: meta.next ?? '', body,
      links: meta.links.map((l: any) => ({ repo:l.repo, branches:l.branches ?? [] })) } };
}
export async function getFeature(home: string, input: any) {
  if (!object(input)) throw Error('需要 feature id'); keys(input,['id']); const id=idOf(input.id);
  return withFeature(home,id,async file=> {
    const before=await read(file); if(!before)return {id,revision:null,record:null};
    if(before.meta.id!==id)throw Error('功能记录 ID 与文件冲突');
    parseFeature(before.text,file,await loadConfig(home));
    return result(id,before.text,before.meta,before.body);
  },true,true);
}
export async function saveFeature(home: string, input: any) {
  if(!object(input))throw Error('需要功能记录'); keys(input,['id','baseRevision','patch']); const id=idOf(input.id);
  if(input.baseRevision!==null && (typeof input.baseRevision!=='string'||!input.baseRevision))throw Error('需要 baseRevision，创建使用 null');
  if(!object(input.patch))throw Error('需要 patch'); keys(input.patch,fields);
  for(const k of ['title','summary','next','body'])if(input.patch[k]!==undefined && typeof input.patch[k]!=='string')throw Error(k+' 需要文本');
  return withFeature(home,id,async file=>{
    const before=await read(file), config=await loadConfig(home);
    const meta=before?structuredClone(before.meta):{id,createdAt:new Date().toISOString(),links:[]};
    if(before){if(before.meta.id!==id)throw Error('功能记录 ID 与文件冲突');parseFeature(before.text,file,config);}
    for(const k of ['title','summary','next'])if(input.patch[k]!==undefined)meta[k]=input.patch[k];
    if(!meta.title?.trim())throw Error('需要功能标题');
    if(input.patch.links!==undefined){
      if(!Array.isArray(input.patch.links))throw Error('links 需要数组');
      for(const link of input.patch.links){
        if(!object(link))throw Error('无效项目关联');keys(link,['repo','branches']);
        if(typeof link.repo!=='string'||!Object.hasOwn(config.repos,link.repo))throw Error(`项目尚未登记：${JSON.stringify(link.repo)}。repo 使用当前实例 projects.json 的项目键；先从目标便笺 getFeature 返回的 context 确认 home、guide 和 cli，读取项目字典复用已有键。确实缺失时，设置 FEATURE_TRACKER_HOME=context.home，使用该 cli 的 discover-repo --cwd <本任务实际工作树> 识别并登记，再重试本记录；未配置 CI/CD 不妨碍登记仓库。`);
        if(!Array.isArray(link.branches)||link.branches.some((b:any)=>typeof b!=='string'||!b.trim()))throw Error('branches 需要非空分支文本数组');
        let prior=meta.links.find((l:any)=>l.repo===link.repo);
        if(!prior){prior={repo:link.repo,prs:[],branches:[]};meta.links.push(prior);}
        prior.branches=[...new Set([...(prior.branches??[]),...link.branches])];
      }
    }
    if(!meta.links.length)throw Error('功能记录需要实际关联项目');
    const body=input.patch.body??before?.body??'';
    const unchanged=before && JSON.stringify(meta)===JSON.stringify(before.meta) && body===before.body;
    // An identical retry is safe, even when its previous successful receipt was lost.
    if(unchanged)return result(id,before.text,before.meta,before.body);
    if(input.baseRevision!==(before?digest(before.text):null))throw Error('Feature revision conflict，请重读后合并');
    const text=`---\n${JSON.stringify(meta)}\n---\n${body}`;
    parseFeature(text,file,config);
    const temp=`${file}.${randomUUID()}.tmp`;
    try {
      await writeFile(temp, text, 'utf8');
      if (before) await rename(temp, file);
      else await link(temp, file);
    } finally { await rm(temp, { force: true }); }
    return result(id,text,meta,body,true);
  },true);
}

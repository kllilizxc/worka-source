import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { ApiError, type GitHubPublicationClient } from '../github-repository';
import { MARKET_CATALOG_BYTES, parseCatalog, type MarketKind } from './catalog';
import { gitBlob } from './source-release';

const catalogFile = 'catalog-v4.jsonl';
const enc = encodeURIComponent;
type Listing = {schemaVersion:4; kind:MarketKind; id:string; author:string; name:string; description:string; repository:string; path:string; icon?:string};
export interface ListingResult { unchanged:boolean; prUrl?:string }
export function publicationStore(address:string) {
  const url = new URL(address);
  if (url.protocol !== 'https:' || url.username || url.password || url.port) throw new Error('无效市场地址');
  if (url.hostname === 'raw.githubusercontent.com') {
    const match = /^\/([\w.-]+)\/([\w.-]+)\/(.+)\/catalog-v4\.jsonl$/.exec(url.pathname);
    if (match) return {origin:'https://github.com',owner:match[1]!,repo:match[2]!,ref:decodeURIComponent(match[3]!)};
  }
  const match = /^\/api\/v3\/repos\/([\w.-]+)\/([\w.-]+)\/contents\/catalog-v4\.jsonl$/.exec(url.pathname);
  if (!match) throw new Error('市场发布需要 GitHub v4 JSONL 目录');
  return {origin:url.origin,owner:match[1]!,repo:match[2]!,ref:url.searchParams.get('ref') ?? undefined};
}
async function optional<T>(request: Promise<T>) {
  try { return await request; } catch (error) { if (!(error instanceof ApiError) || error.status !== 404) throw error; }
}
function changeListing(text:string, item:Listing, origin:string, sorted = true) {
  const check = (raw:string) => parseCatalog(raw,undefined,[origin],error => {throw error;});
  check(text);
  const lines: string[] = text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const id = item.id.trim();
  let previous:string|undefined, insertAt = lines.length, result:string|undefined;
  for (let index=0; index<lines.length; index++) {
    const line = lines[index]!;
    if (!line.trim()) continue;
    const row = JSON.parse(line);
    if (sorted && row.id > item.id && insertAt === lines.length) insertAt = index;
    if (row.id.trim() !== id && !(row.repository.toLowerCase() === item.repository.toLowerCase() && row.path === item.path)) continue;
    if (previous !== undefined || row.kind !== item.kind || row.author.toLowerCase() !== item.author.toLowerCase()) throw new Error('商品 ID 或仓库路径已被其他条目使用');
    previous = JSON.stringify(row);
    const updated = {...row,name:item.name,description:item.description,repository:item.repository,path:item.path};
    if (Object.keys(updated).some(key=>updated[key]!==row[key])) {
      lines[index] = JSON.stringify(updated) + (line.endsWith('\r\n') ? '\r\n' : line.endsWith('\n') ? '\n' : '');
      result = lines.join('');
    }
  }
  if (previous === undefined) {
    const row = JSON.stringify(item) + '\n';
    if (insertAt === lines.length && text && !text.endsWith('\n')) lines.push('\n',row);
    else lines.splice(insertAt,0,row);
    result = lines.join('');
  }
  if (result !== undefined) check(result);
  return {content:result,previous};
}

async function readCatalog(client:GitHubPublicationClient, api:string, ref:string) {
  const file = await client.request<{sha:string;size:number;encoding:string;content:string}>(api+'/contents/'+catalogFile+'?ref='+ref);
  if (!Number.isSafeInteger(file.size) || file.size < 0 || file.size>MARKET_CATALOG_BYTES || !/^[a-f0-9]{40}$/.test(file.sha)) throw new Error('市场目录文件无效或过大');
  const blob = file.encoding==='base64' ? file : await client.request<{encoding:string;content:string}>(api+'/git/blobs/'+file.sha);
  if (blob.encoding!=='base64') throw new Error('无法读取市场目录');
  const bytes=Buffer.from(blob.content,'base64');
  if (bytes.length!==file.size || gitBlob(bytes)!==file.sha) throw new Error('市场目录内容不完整');
  return {sha:file.sha,text:bytes.toString('utf8')};
}

type ListingPR = {number:number;html_url:string};
type ListingStatus = {state:string;mergeable:boolean|null;base:{ref:string;repo:{full_name:string}};head:{sha:string;ref:string;repo:{full_name:string}|null}};
async function listingStatus(client:GitHubPublicationClient, path:string, signal:AbortSignal) {
  for (let attempt=0; ; attempt++) {
    const pr = await client.request<ListingStatus>(path);
    if (pr.state !== 'open') throw new Error('投稿状态已变化，请重试');
    if (typeof pr.mergeable === 'boolean') return pr;
    if (attempt === 4) throw new Error('GitHub 正在检查投稿冲突，请稍后重试');
    await delay(500,undefined,{signal});
  }
}

/** An explicit listing request edits one line on a branch. Retrying an identical request returns its existing PR. */
export async function submitCatalogListing(client:GitHubPublicationClient,store:ReturnType<typeof publicationStore>,item:Listing,signal:AbortSignal):Promise<ListingResult> {
  const repo = store.owner+'/'+store.repo, api='/repos/'+repo;
  const market = await client.request<{default_branch:string;permissions?:{push:boolean};allow_forking?:boolean}>(api);
  const baseBranch = store.ref ?? market.default_branch;
  const base = await client.request<{sha:string;commit:{tree:{sha:string}}}>(api+'/commits/'+enc(baseBranch));
  const file = await readCatalog(client,api,base.sha);
  const {content:result,previous} = changeListing(file.text,item,store.origin);
  if (result === undefined) return {unchanged:true};
  const digest = createHash('sha256').update(JSON.stringify([baseBranch,item])).digest('hex');
  const branch='worka/listing/'+digest.slice(0,24), owner=market.permissions?.push ? store.owner : item.author;
  const head=owner+':'+branch;
  const prior = () => client.request<ListingPR[]>(api+'/pulls?state=open&head='+enc(head)+'&base='+enc(baseBranch));
  const open=(await prior())[0];
  const destination=owner+'/'+store.repo;
  const status=open && await listingStatus(client,api+'/pulls/'+open.number,signal);
  if (status && (status.base.ref!==baseBranch || status.base.repo.full_name.toLowerCase()!==repo.toLowerCase() ||
      status.head.ref!==branch || status.head.repo?.full_name.toLowerCase()!==destination.toLowerCase())) {
    throw new Error('投稿分支或市场目录已变化，请重试');
  }
  if (open && status?.mergeable) return {unchanged:false,prUrl:open.html_url};
  if (!open && !market.permissions?.push) {
    if (market.allow_forking===false) throw new Error('市场未开放 Fork，需要写入权限才能提交 PR');
    const fork=await optional(client.request<{parent?:{full_name:string}}>('/repos/'+destination));
    if (fork && fork.parent?.full_name.toLowerCase()!==repo.toLowerCase()) throw new Error('当前账号下存在同名非市场 Fork 仓库');
    if (!fork) await client.request(api+'/forks','POST',{});
    for (let attempt=0; !await optional(client.request('/repos/'+destination+'/branches/'+enc(market.default_branch))); attempt++) {
      if (attempt>=29) throw new Error('GitHub 仍在创建 Fork，请稍后重试');
      await delay(2000,undefined,{signal});
    }
  }
  const dest='/repos/'+destination, ref=dest+'/git/ref/heads/'+enc(branch);
  let existing=await optional(client.request<{object:{sha:string}}>(ref));
  if (status && status.head.sha!==existing?.object.sha) throw new Error('投稿分支已变化，请重试');
  if (!existing) {
    try { await client.request(dest+'/git/refs','POST',{ref:'refs/heads/'+branch,sha:base.sha}); }
    catch (e) { if (!(e instanceof ApiError) || e.status!==422) throw e; existing=await client.request(ref); }
  }
  let needsWrite=true;
  const tip=existing?.object.sha;
  if (tip && tip!==base.sha) {
    const history=await client.request<{ahead_by:number;merge_base_commit:{sha:string};files:{filename:string;sha:string}[]}>(dest+'/compare/'+base.sha+'...'+tip);
    if (history.ahead_by===0) {
      // A previous attempt stopped at its base, or its PR has since been merged.
      await client.request(dest+'/git/refs/heads/'+enc(branch),'PATCH',{sha:base.sha,force:false});
    } else {
      // The branch can already contain this proposal even if unrelated catalog rows have since changed.
      const mergeBase=history.merge_base_commit.sha;
      const original=mergeBase===base.sha ? file : await readCatalog(client,api,mergeBase);
      const proposal=changeListing(original.text,item,store.origin);
      const matches=(content:string|undefined)=>content!==undefined && history.files[0]?.sha===gitBlob(Buffer.from(content));
      // Older pending submissions appended new rows at EOF.
      if (history.files.length!==1 || history.files[0]?.filename!==catalogFile ||
          !(matches(proposal.content) || matches(changeListing(original.text,item,store.origin,false).content))) {
        throw new Error('投稿分支或市场目录已变化，请检查现有投稿');
      }
      if (open && mergeBase!==base.sha) {
        if (proposal.previous!==previous) throw new Error('市场里的同一条目已被修改，请检查现有投稿');
        // Keep the reviewed head as a parent: a concurrent branch edit makes the fast-forward fail.
        const tree=await client.request<{sha:string}>(dest+'/git/trees','POST',{base_tree:base.commit.tree.sha,
          tree:[{path:catalogFile,mode:'100644',type:'blob',content:result}]});
        const commit=await client.request<{sha:string}>(dest+'/git/commits','POST',{tree:tree.sha,parents:[tip,base.sha],
          message:'Resolve catalog conflict for '+item.id+'\n\nGeneration-Mode: AI-Pure'});
        await client.request(dest+'/git/refs/heads/'+enc(branch),'PATCH',{sha:commit.sha,force:false});
      }
      needsWrite=false;
    }
  }
  if (needsWrite) {
    try {
      await client.request(dest+'/contents/'+catalogFile,'PUT',{branch,sha:file.sha,content:Buffer.from(result).toString('base64'),message:'Update Worka listing '+item.id+'\n\nGeneration-Mode: AI-Pure'});
    } catch (error) {
      // Another identical submission may have written the branch between our ref read and CAS.
      if (!(error instanceof ApiError) || (error.status!==409 && error.status!==422)) throw error;
      const written=await client.request<{sha:string}>(dest+'/contents/'+catalogFile+'?ref='+enc(branch));
      if (written.sha!==gitBlob(Buffer.from(result))) throw error;
    }
  }
  if (open) return {prUrl:open.html_url,unchanged:false};
  try {
    const pr=await client.request<{html_url:string}>(api+'/pulls','POST',{title:'Update listing '+item.id,head,base:baseBranch,body:item.description+'\n\n'+item.repository});
    return {prUrl:pr.html_url,unchanged:false};
  } catch (error) {
    const existing=(await prior())[0];
    if (existing) return {prUrl:existing.html_url,unchanged:false};
    throw error;
  }
}

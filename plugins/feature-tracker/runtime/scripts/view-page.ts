import {createHash} from 'node:crypto';
import {projectTracker} from '../../../../templates/feature-progress/projection';

type Filter = 'all'|'has-links'|'pending'|'merged'|'archived';
export type ViewInput = {filter?:Filter; search?:string; cursor?:string; ids?:string[]};
const digest = (value:unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** Filter using the same projection as the existing view, then bound the wire response. */
export function trackerViewPage(state:any, input:ViewInput = {}) {
  if (!input || typeof input !== 'object' || input.filter !== undefined && !['all','has-links','pending','merged','archived'].includes(input.filter)
    || input.search !== undefined && (typeof input.search !== 'string' || input.search.length>1024)
    || input.cursor !== undefined && (typeof input.cursor !== 'string' || input.cursor.length>4096)
    || input.ids !== undefined && (!Array.isArray(input.ids) || input.ids.length>21 || input.ids.some(id=>typeof id!=='string' || !id))) throw Error('功能页面参数无效');
  const projected = projectTracker(state, []);
  const filter = input.filter ?? 'all', term = (input.search ?? '').trim().toLowerCase();
  const entries = projected.features.map((feature: any) => {
    const {body,...rest} = feature;
    return {...rest,hasBody:Boolean(body?.trim())};
  });
  const wanted = input.ids ? new Set(input.ids) : undefined;
  const matching = entries.filter((feature: any) => {
    if (wanted) return wanted.has(feature.id);
    if (filter === 'archived' ? !feature.archived : feature.archived) return false;
    if (filter === 'has-links' && !feature.links.length) return false;
    if (filter === 'pending' && !feature.links.some((link:any) => ['dev','pre','main'].some(env => link.envBranches[env]?.merge?.tone === 'pending'))) return false;
    if (filter === 'merged' && !(feature.links.length && feature.totalPrs > 0 && feature.mergedPrs === feature.totalPrs)) return false;
    return !term || [feature.title, feature.summary, feature.id, feature.next, ...feature.links.map((link:any)=>link.repoName)].some(value=>String(value ?? '').toLowerCase().includes(term));
  });
  const revision = digest([entries,projected.errors]), scope = digest([filter,term,input.ids ?? null]);
  let start = 0;
  if (input.cursor) {
    let cursor:{revision:string;scope:string;offset:number};
    try { cursor = JSON.parse(Buffer.from(input.cursor,'base64url').toString('utf8')); }
    catch { throw Error('分页游标无效，请返回首页'); }
    if (cursor.revision !== revision || cursor.scope !== scope || !Number.isSafeInteger(cursor.offset) || cursor.offset < 0 || cursor.offset > matching.length) throw Error('功能记录已变化，请返回首页');
    start = cursor.offset;
  }
  const {features:_,...base} = projected;
  const items: typeof entries = [];
  for (const item of matching.slice(start,start+(wanted ? 21 : 20))) {
    if (Buffer.byteLength(JSON.stringify({...base,features:[...items,item]})) > (wanted ? 350_000 : 160_000)) {
      if (!items.length) throw Error('单条功能记录过大，无法显示');
      break;
    }
    items.push(item);
  }
  const end = start + items.length;
  if (wanted && end < matching.length) throw Error('待核对的功能记录过大');
  return {...base,features:items,revision,matchedCount:matching.length,
    ...(end < matching.length ? {next:Buffer.from(JSON.stringify({revision,scope,offset:end})).toString('base64url')} : {})};
}

import type {RemoteJson} from '../../sdk/remote-access/src';
const forbidden=new Set(['__proto__','prototype','constructor']);
/** Dotted paths deliberately have no escaping syntax. Literal keys containing a
 * dot can still use the existing top-level selector. Wildcards select array
 * items or map values without copying unselected siblings. */
export function parseSharedStatePaths(value:unknown,fields:'all'|readonly string[]):string[]|undefined{
 if(value===undefined)return undefined;
 if(fields==='all'||!Array.isArray(value)||value.length>64||new Set(value).size!==value.length)throw Error('sharing.statePaths 需要最多 64 个不重复的嵌套字段路径，且不能与 all 同用');
 for(const path of value){
  if(typeof path!=='string'||path.length>640)throw Error('共享字段路径无效');
  const parts=path.split('.');
  if(parts.length<2||parts.length>8||parts[0]==='*'||fields.includes(parts[0]!)||parts.some(part=>!part||part.length>160||forbidden.has(part)))throw Error('共享字段路径无效或与顶层字段重叠');
 }
 return [...value];
}
type Selector={all?:true;children:Map<string,Selector>};
function tree(paths:readonly string[]):Selector{
 const root:Selector={children:new Map()};
 for(const path of paths){let node=root;for(const part of path.split('.')){let child=node.children.get(part);if(!child){child={children:new Map()};node.children.set(part,child)}node=child}node.all=true}
 return root;
}
function select(value:RemoteJson,nodes:readonly Selector[]):RemoteJson|undefined{
 if(nodes.some(node=>node.all))return structuredClone(value);
 if(!value||typeof value!=='object')return undefined;
 if(Array.isArray(value)){
  const wildcard=nodes.flatMap(node=>node.children.has('*')?[node.children.get('*')!]:[]);
  if(!wildcard.length)return undefined;
  return value.map(item=>select(item,wildcard)??null);
 }
 const result:Record<string,RemoteJson>={};
 for(const [key,item]of Object.entries(value)){
  if(forbidden.has(key))continue;
  const matched=nodes.flatMap(node=>[node.children.get(key),node.children.get('*')].filter((child):child is Selector=>!!child));
  if(!matched.length)continue;
  const projected=select(item,matched);if(projected!==undefined)result[key]=projected;
 }
 return result;
}
export function projectSharedState(value:RemoteJson,fields:'all'|readonly string[],paths?:readonly string[]):RemoteJson{
 if(fields==='all')return structuredClone(value);
 const selected=select(value,[tree(paths??[])])??{};
 if(!value||typeof value!=='object'||Array.isArray(value))return {};
 const result=selected as Record<string,RemoteJson>;
 for(const field of fields)if(!forbidden.has(field)&&Object.hasOwn(value,field))result[field]=structuredClone(value[field]!);
 return result;
}

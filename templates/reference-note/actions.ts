import {z} from '@realiz3r/worka-runtime';
import type {JsonValue} from '@realiz3r/worka-runtime';
import {note,documentReadSchema,readInputSchema,resourceSchema,type DocumentRead} from './model';
export type {Data,Resource} from './model';
export {note} from './model';

export const document = note.query({visibility:'public',description:'按已登记资料路径和行范围读取原文件内容。',input:readInputSchema.extend({pages:z.number().int().min(1).max(100).optional()}),output:documentReadSchema.loose()}, async (ctx, input) => {
    const startLine=input.startLine??1,maxLines=input.maxLines??240,pages=input.pages??1;
    if(!Number.isInteger(startLine)||startLine<1||!Number.isInteger(maxLines)||maxLines<1||maxLines>500||!Number.isInteger(pages)||pages<1||pages>100)throw new Error('Invalid document line range');
    const snapshot=await ctx.resources.read<Omit<DocumentRead,'startLine'|'endLine'>>({name:'extension.reference.file',input:{resourcePath:input.resourcePath,...(input.path?{path:input.path}:{}),...(input.from?{from:input.from}:{})} as JsonValue});
    if(snapshot.error)throw new Error(snapshot.error);
    const source=snapshot.data;
    if(!source) throw new Error('资料暂时不可用，请重新读取。');
    return {...source,content:source.content.split(/\r?\n/).slice(startLine-1,startLine-1+maxLines*pages).join('\n'),startLine,endLine:Math.min(source.totalLines,startLine-1+maxLines*pages)};
  });

/** Registration metadata is safe to discover without reading file bodies. */
export const resources = note.query({visibility:'public', description:'列出已登记资料入口。', input:z.object({}), output:z.array(z.object({resourcePath:z.string(),title:z.string(),entry:z.string(),root:z.string().nullable()}))}, async ctx => {
  const config = await ctx.config.read();
  return (config.resources ?? []).map(resource => ({resourcePath:resource.path,title:resource.title,entry:resource.entry ?? resource.path,root:resource.root ?? null}));
});

/** Explicit refresh revalidates the same local projection used by cold reads. */
export const refreshDocument = note.action({ visibility:'public', idempotent:true, description:'强制重新读取已登记的本机资料并发布最新快照。',
  input:readInputSchema.extend({pages:z.number().int().min(1).max(100).optional()}), output:documentReadSchema.loose(),
}, async (ctx,input) => {
  const snapshot = await ctx.resources.revalidate({name:'extension.reference.file',input:{resourcePath:input.resourcePath,...(input.path?{path:input.path}:{}),...(input.from?{from:input.from}:{})}});
  if(snapshot.error || !snapshot.data) throw new Error(snapshot.error ?? '资料尚未就绪');
  return ctx.runQuery(document,input);
});

/** Explicit registration validates readability before changing the configuration. */
export const addResource = note.action({description:'登记一份可读取的本机文件或资料目录。', input:z.object({path:z.string(),title:z.string().optional()}), output:resourceSchema, visibility:'private',requiresConfig:false}, async (ctx, input) => {
  const resource=resourceSchema.parse(await ctx.host.extensions.request('reference','inspectResource',input));
  await ctx.runMutation(registerResource, resource);
  return resource;
});

/** The transaction rechecks uniqueness against the current configuration. */
export const registerResource = note.mutation({ input: resourceSchema, output: resourceSchema }, async (ctx, resource) => {
  const config = await ctx.config.read();
  const resources = config.resources ?? [];
  if (resources.some(item => item.path === resource.path)) throw new Error('这份资料已经登记，可以直接在列表中打开。');
  await ctx.config.update({ resources: [...resources, resource] });
  return resource;
});

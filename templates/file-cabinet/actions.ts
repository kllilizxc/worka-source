import { fileRefSchema, z } from '@realiz3r/worka-runtime';
import { entry, file, note } from './model';
export { note } from './model';

export const list = note.query({
  visibility: 'public',
  description: '列出文件柜文件。id 是柜内托管附件引用。',
  output: z.array(entry),
}, async ctx => (await ctx.db.list('files')).filter(row => !row.removed).sort((a, b) => b.addedAt - a.addedAt));

export const commitFile = note.mutation({
  visibility: 'private',
  input: file, output: file,
}, async (ctx, { id, ...metadata }) => {
  const existing = await ctx.db.get('files', id);
  if (existing?.removed) throw new Error('此附件已移除。重新添加时请使用新的请求标识。');
  if (!existing) await ctx.db.put('files', id, { ...metadata, addedAt: Date.now() });
  return { id, ...metadata };
});

export const register = note.action({
  visibility: 'public',
  description: '保存已获准读取的附件副本。source 接收本桌 note-file 引用，或当前会话内真实附件的 attachmentId。重试时使用相同 requestId。',
  input: z.object({
    source: z.union([fileRefSchema.strict(), z.object({ attachmentId: z.string().min(1).max(512) }).strict()]),
    requestId: z.string().min(1).max(200),
  }),
  output: file,
  idempotent: true,
}, async (ctx, { source, requestId }) => {
  if ('attachmentId' in source) {
    if (!ctx.files.copySessionAttachment) throw new Error('当前宿主尚未支持直接登记会话附件。可使用托管 note-file 引用。');
    const copy = await ctx.files.copySessionAttachment({ attachmentId: source.attachmentId, requestId: `cabinet:${requestId}` });
    return ctx.runMutation(commitFile, copy);
  }
  const { name, mime } = await ctx.files.info(source);
  const bytes = await ctx.files.read(source);
  const copy = await ctx.files.put(bytes, { name, mime, requestId: `cabinet:${requestId}` });
  return ctx.runMutation(commitFile, copy);
});

export const getFile = note.query({
  visibility: "private",
  input: fileRefSchema,
  output: entry.nullable(),
}, (ctx, { id }) => ctx.db.get('files', id));

export const markRemoved = note.mutation({
  visibility: 'private',
  input: fileRefSchema,
  output: z.boolean(),
}, async (ctx, { id }) => {
  await ctx.db.patch('files', id, { removed: true });
  return true;
});

export const remove = note.action({
  visibility: 'private',
  description: '撤销文件柜副本的附件引用，并移除列表条目。',
  input: fileRefSchema, output: z.boolean(), idempotent: true,
}, async (ctx, ref) => {
  const row = await ctx.runQuery(getFile, ref);
  if (!row || row.removed) return false;
  await ctx.files.remove(ref);
  return ctx.runMutation(markRemoved, ref);
});

import { z } from '@realiz3r/worka-runtime';
import { capacity, detail, note, title } from './model';
import { summarize } from './semantics';
export { note } from './model';

export const list = note.query({
  visibility: 'public',
  description: 'Read every item, including archived items, with its ID, title, optional detail, completion and archive state.',
  output: z.array(z.object({ id: z.string(), title, detail: detail.optional(), done: z.boolean(), archived: z.boolean().optional() })),
}, ctx => ctx.db.list('items'));

export const overview = note.query({
  description: 'Read the list kind and its presentation summary.',
  input: z.object({ name: z.string().optional() }),
  output: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('task'), total: z.number(), completed: z.number() }),
    z.object({ kind: z.literal('log'), total: z.number(), latest: z.string().optional() }),
    z.object({ kind: z.literal('brief'), total: z.number(), summary: z.string() }),
  ]),
}, async (ctx, input) => summarize((await ctx.config.read()).kind, await ctx.db.list('items'), input.name));

export const add = note.mutation({
  description: 'Add one item to the list, with an optional detail note or summary.',
  input: z.object({ title, detail: detail.optional() }), output: z.string(),
}, async (ctx, input) => {
  if ((await ctx.db.list('items')).length >= capacity) throw new Error('List is full');
  return ctx.db.insert('items', { title: input.title, ...(input.detail !== undefined ? { detail: input.detail } : {}), done: false, createdAt: new Date().toISOString() });
});

export const toggle = note.mutation({ description: 'Toggle an item’s completion state.', input: z.object({ id: z.string() }) }, async (ctx, { id }) => {
  const item = await ctx.db.get('items', id);
  if (!item) throw new Error('Item no longer exists');
  await ctx.db.patch('items', id, { done: !item.done });
});

export const rename = note.mutation({ description: 'Replace the title; omit detail to keep it or pass an empty string to clear it.', input: z.object({ id: z.string(), title, detail: detail.optional() }) }, async (ctx, { id, title, detail }) => {
  if (!await ctx.db.get('items', id)) throw new Error('Item no longer exists');
  await ctx.db.patch('items', id, { title, ...(detail !== undefined ? { detail } : {}) });
});

export const archive = note.mutation({ description: 'Archive an item without deleting it; it remains in the list query and can be restored.', input: z.object({ id: z.string() }) }, async (ctx, { id }) => {
  if (!await ctx.db.get('items', id)) throw new Error('Item no longer exists');
  await ctx.db.patch('items', id, { archived: true });
});

export const restore = note.mutation({ description: 'Restore an archived item to the active list.', input: z.object({ id: z.string() }) }, async (ctx, { id }) => {
  if (!await ctx.db.get('items', id)) throw new Error('Item no longer exists');
  await ctx.db.patch('items', id, { archived: false });
});

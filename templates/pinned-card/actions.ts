import { z } from '@realiz3r/worka-runtime';
import { note, pinnedCardSchema, pinnedImageSchema, pinnedSourceSchema } from './model';
export { note } from './model';

export const MAIN_ID = 'main';

export const get = note.query({
  visibility: 'public',
  description: '读取固定在桌面上的图片或消息内容。',
  output: pinnedCardSchema.extend({ id: z.string() }).nullable(),
}, ctx => ctx.db.get('card', MAIN_ID));

export const setCard = note.mutation({
  visibility: 'public',
  description: '设置或替换此桌面固定卡片的图片或消息内容。',
  input: z.object({
    kind: z.enum(['image', 'message']),
    text: z.string().max(100_000).optional(),
    caption: z.string().max(1000).optional(),
    images: z.array(pinnedImageSchema).max(12).optional(),
    source: pinnedSourceSchema.optional(),
  }),
  output: pinnedCardSchema.extend({ id: z.string() }),
}, async (ctx, input) => {
  const existing = await ctx.db.get('card', MAIN_ID);
  const next = {
    kind: input.kind,
    ...(input.text !== undefined ? { text: input.text } : {}),
    ...(input.caption !== undefined ? { caption: input.caption } : {}),
    ...(input.images && input.images.length > 0 ? { images: input.images } : {}),
    ...(input.source !== undefined ? { source: input.source } : existing?.source ? { source: existing.source } : {}),
    updatedAt: Date.now(),
  };
  await ctx.db.put('card', MAIN_ID, next);
  return { id: MAIN_ID, ...next };
});

export const updateText = note.mutation({
  visibility: 'private',
  description: '更新固定卡片的说明或消息正文。',
  input: z.object({
    text: z.string().max(100_000).optional(),
    caption: z.string().max(1000).optional(),
  }),
  output: pinnedCardSchema.extend({ id: z.string() }),
}, async (ctx, input) => {
  const existing = await ctx.db.get('card', MAIN_ID);
  const next = {
    kind: existing?.kind ?? 'message',
    ...(input.text !== undefined ? { text: input.text } : existing?.text !== undefined ? { text: existing.text } : {}),
    ...(input.caption !== undefined ? { caption: input.caption } : existing?.caption !== undefined ? { caption: existing.caption } : {}),
    ...(existing?.images?.length ? { images: existing.images } : {}),
    ...(existing?.source ? { source: existing.source } : {}),
    updatedAt: Date.now(),
  };
  await ctx.db.put('card', MAIN_ID, next);
  return { id: MAIN_ID, ...next };
});

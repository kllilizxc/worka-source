import { defineNote, z } from '@realiz3r/worka-runtime';

export const title = z.string().trim().min(1).max(600);
export const detail = z.string().trim().max(2000);
export const capacity = 50;
export const note = defineNote({
  config: { schema: z.object({ kind: z.enum(['task', 'log', 'brief']).optional() }), defaults: {} },
  collections: { items: { schema: z.object({ title, detail: detail.optional(), done: z.boolean(), archived: z.boolean().optional(), createdAt: z.string().optional() }) } },
});

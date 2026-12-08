import {defineNote, z} from '@realiz3r/worka-runtime';

export const taskSchema = z.object({
  id: z.string().trim().min(1),
  title: z.string().trim().min(1),
  previousTitles: z.array(z.string().trim().min(1)).optional(),
  sessionId: z.string().trim().min(1).optional(),
  archived: z.boolean().optional(),
  archivedAt: z.number().int().nonnegative().optional(),
  progress: z.object({
    status: z.enum(['in-progress', 'completed', 'blocked']),
    summary: z.string().trim().min(1).max(1000).optional(),
    revision: z.number().int().positive(),
    updatedAt: z.number().int().nonnegative(),
  }).optional(),
  readRevision: z.number().int().nonnegative().optional(),
});
export type Task = z.infer<typeof taskSchema>;
export const note = defineNote({
  records: [{collection:'tasks',id:'/id',route:{path:'/tasks/:taskId',param:'taskId'},label:'/title',session:'/sessionId',identities:[{namespace:'feature',value:'/featureId'}]}],

  collections: {
    tasks: { schema: taskSchema.omit({ id: true }).extend({ registeredAt: z.number().int().nonnegative(), featureId:z.string().optional() }), indexes: [['registeredAt']] },
    stats: { scope: 'derived', schema: z.object({ count: z.number().int().nonnegative().optional(), archivedCount: z.number().int().nonnegative().optional(), revision: z.number().int().nonnegative() }) },
    summaries: { schema: z.object({sourceNoteId:z.string().optional(),sourceItemId:z.string().optional(),sourceLabel:z.string().optional(),originKind:z.string().optional(),historicalSummary:z.string().optional(),createdAt:z.number(),updatedAt:z.number(),reviewRequired:z.boolean(),preview:z.object({noteId:z.string(),key:z.string(),status:z.string()}).optional(),report:z.object({noteId:z.string(),runId:z.string(),summary:z.string(),status:z.string()}).optional()}) },
    history: { schema:z.object({task:z.json(),details:z.json()}) },
  },
  update: {
    dataVersion: 'execution-list-note@3',
    async afterImport(ctx) {
      const tasks: Array<Record<string, any>> = [];
      let cursor: string | undefined;
      do {
        const page = await ctx.db.page('tasks', cursor ? { cursor } : {});
        for (const t of page.items) tasks.push(t as Record<string, any>);
        cursor = page.next;
      } while (cursor);
      let archivedCount = 0;
      for (const row of tasks) {
        if (row.archived) archivedCount += 1;
        if (row.sessionId !== undefined) {
          const { id, sessionId: _s, ...clean } = row;
          await ctx.db.put('tasks', id, clean as any);
        }
      }
      if (tasks.length > 0) {
        await ctx.db.put('stats', 'list', { count: tasks.length, archivedCount, revision: 1 });
      }
    },
  },
});

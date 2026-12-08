import { binding, defineNote, z } from '@realiz3r/worka-runtime';

export const resourceSchema = z.object({
  title: z.string(), path: z.string(), root: z.string().optional(),
  linkBase: z.string().optional(), revision: z.string().optional(), entry: z.string().optional(),
});
export type Resource = z.infer<typeof resourceSchema>;
export const referenceStateSchema = z.looseObject({
  title: z.string().optional(),
  resourceRevisions: z.record(z.string(), z.string()).optional(),
});
export const referenceConfigSchema = z.looseObject({ resources: z.array(resourceSchema).default([]) });
export type Data = z.infer<typeof referenceStateSchema> & z.infer<typeof referenceConfigSchema>;
export type ReferenceState = z.infer<typeof referenceStateSchema>;

export const note = defineNote({
  bindings: {
    reference: binding.service('reference', { description: 'Local reference document reader' }),
  },
  config: { schema: referenceConfigSchema, defaults: { resources: [] }, localFields: ['resources'] },
  update: {
    dataVersion: 'reference-note@3',
    checks: [{
      name: '关键能力与稳定身份',
      async run(ctx): Promise<boolean> {
        const config = await ctx.config.read();
        return config.resources === undefined || Array.isArray(config.resources) && config.resources.every(resource =>
          typeof resource.path === 'string' && (resource.title === undefined || typeof resource.title === 'string'));
      },
    }],
  },
});

export const readInputSchema = z.object({
  resourcePath: z.string(), path: z.string().optional(), from: z.string().optional(),
  startLine: z.number().int().min(1).optional(), maxLines: z.number().int().min(1).max(500).optional(),
});
export type ReadInput = z.infer<typeof readInputSchema>;

export const documentReadSchema = z.object({
  resourcePath: z.string(), path: z.string(), displayPath: z.string(), content: z.string(),
  format: z.string(), revision: z.string(), startLine: z.number(), endLine: z.number(), totalLines: z.number(),
});
export type DocumentRead = z.infer<typeof documentReadSchema>;

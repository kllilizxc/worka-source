import { z } from '@realiz3r/worka-runtime';

/** Source identity and version, never a copy of the source's contents. */
export const followUpSourceSchema = z.object({
  noteId: z.string().min(1), recordId: z.string().min(1), revision: z.string().min(1),
  label: z.string().optional(), url: z.string().optional(),
});
export const followUpBasisSchema = z.object({
  kind: z.enum(['assignment', 'commitment', 'direct-request', 'user-request']),
  description: z.string().trim().min(1), reference: followUpSourceSchema,
});
export const followUpNextSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('ready'), description: z.string().trim().min(1) }),
  z.object({ kind: z.literal('waiting'), description: z.string().trim().min(1),
    source: z.object({ noteId: z.string().min(1), recordId: z.string().min(1).optional() }), at: z.number().int().nonnegative().optional() }),
  z.object({ kind: z.literal('review'), description: z.string().trim().min(1), at: z.number().int().nonnegative() }),
  z.object({ kind: z.literal('decision'), description: z.string().trim().min(1), decisionId: z.string().min(1) }),
  z.object({ kind: z.literal('done'), description: z.string().trim().min(1) }),
]);
export const followUpSchema = z.object({
  ownerConnectionId: z.string().min(1), version: z.number().int().positive(), paused: z.boolean(),
  pausedAt: z.number().int().nonnegative().optional(),
  basis: followUpBasisSchema, deliverable: z.string().trim().min(1),
  sources: z.array(followUpSourceSchema), evidence: z.array(followUpSourceSchema), next: followUpNextSchema,
});
export type FollowUpSource = z.infer<typeof followUpSourceSchema>;
export type FollowUp = z.infer<typeof followUpSchema>;

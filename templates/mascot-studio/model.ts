import { defineNote, z } from '@realiz3r/worka-runtime';

/** A pack is the manifest (all data) plus one module of draw functions; see SKILL.md. */
export const MAX_SOURCE = 256 * 1024;
export const packSchema = z.object({
  manifest: z.record(z.string(), z.unknown()),
  source: z.string().min(1).max(MAX_SOURCE),
  updatedAt: z.string(),
  /** When the current version was last installed with mascot.packs.install. */
  installedAt: z.string().optional(),
});
export type Pack = z.infer<typeof packSchema>;

export const note = defineNote({
  collections: { packs: { schema: packSchema } },
});

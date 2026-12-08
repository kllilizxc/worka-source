import { defineNote, z, fileRefSchema } from '@realiz3r/worka-runtime';

export const file = fileRefSchema.extend({
  name: z.string(),
  mime: z.string(),
  size: z.number().int().nonnegative(),
  sha256: z.string(),
});
export const entry = file.extend({ addedAt: z.number(), removed: z.boolean().optional() });
export type CabinetFile = z.infer<typeof file>;

export const note = defineNote({
  collections: { files: { schema: entry.omit({ id: true }) } },
});

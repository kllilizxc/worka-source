import { defineNote, fileRefSchema, z } from '@realiz3r/worka-runtime';

export const pinnedImageSchema = fileRefSchema.extend({
  name: z.string().max(255),
  mime: z.string().max(255),
  size: z.number().int().nonnegative(),
  sha256: z.string().max(128),
  width: z.number().int().positive().max(16384).optional(),
  height: z.number().int().positive().max(16384).optional(),
  alt: z.string().max(500).optional(),
});

export const pinnedSourceSchema = z.object({
  sessionId: z.string().max(256).optional(),
  messageId: z.string().max(256).optional(),
  role: z.enum(['assistant', 'user', 'notice']).optional(),
  label: z.string().max(200).optional(),
  pinnedAt: z.number(),
});

export const pinnedCardSchema = z.object({
  kind: z.enum(['image', 'message']),
  text: z.string().max(100_000).optional(),
  caption: z.string().max(1000).optional(),
  images: z.array(pinnedImageSchema).max(12).optional(),
  source: pinnedSourceSchema.optional(),
  updatedAt: z.number(),
});

export type PinnedImage = z.infer<typeof pinnedImageSchema>;
export type PinnedSource = z.infer<typeof pinnedSourceSchema>;
export type PinnedCard = z.infer<typeof pinnedCardSchema>;

export const note = defineNote({
  collections: {
    card: { schema: pinnedCardSchema },
  },
});

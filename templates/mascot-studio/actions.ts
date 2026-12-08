import { z } from '@realiz3r/worka-runtime';
import { MAX_SOURCE, note } from './model';
export { note } from './model';

const packId = z.string().regex(/^[a-z0-9][a-z0-9-]{1,39}$/);
const listed = z.object({ id: z.string(), manifest: z.record(z.string(), z.unknown()), source: z.string(), updatedAt: z.string(), installedAt: z.string().optional() });

export const packs = note.query({
  visibility: 'public',
  description: 'Every pack in the workshop: its manifest, pack.js source, last save time and last install time.',
  output: z.array(listed),
}, ctx => ctx.db.list('packs'));

export const savePack = note.mutation({
  visibility: 'public',
  description: 'Save a pack draft (manifest.json content and pack.js source). The pack id in the manifest is its key; saving again replaces it and clears the install mark.',
  input: z.object({ manifest: z.record(z.string(), z.unknown()), source: z.string().min(1).max(MAX_SOURCE) }),
  output: z.string(),
}, async (ctx, { manifest, source }) => {
  const id = packId.parse(manifest.id);
  await ctx.db.put('packs', id, { manifest, source, updatedAt: new Date().toISOString() });
  return id;
});

export const markInstalled = note.mutation({
  visibility: 'public',
  description: 'Record that the saved version of a pack was installed with mascot.packs.install.',
  input: z.object({ id: packId }),
}, async (ctx, { id }) => {
  if (!await ctx.db.get('packs', id)) throw new Error('Pack not found');
  await ctx.db.patch('packs', id, { installedAt: new Date().toISOString() });
});

export const removePack = note.mutation({
  visibility: 'public',
  description: 'Delete a pack draft from the workshop. Uninstalling is separate (mascot.packs.remove).',
  input: z.object({ id: packId }),
}, async (ctx, { id }) => { await ctx.db.delete('packs', id); });

import type { Theme } from './theme';

const LEGACY_NOTE_PALETTES = ['blue', 'violet', 'rose', 'amber', 'green', 'teal'] as const;
const ACTIVE_NOTE_PALETTES = [...LEGACY_NOTE_PALETTES, 'orange', 'fuchsia'] as const;
export const NOTE_PALETTES = [...LEGACY_NOTE_PALETTES, 'orange', 'lime', 'cyan', 'indigo', 'fuchsia', 'slate'] as const;
export type NotePaletteId = typeof NOTE_PALETTES[number];
export function isNotePalette(value: unknown): value is NotePaletteId {
  return typeof value === 'string' && NOTE_PALETTES.includes(value as NotePaletteId);
}
/** Pick once from the 8 distinct identity colours, preferring the least-used among recent peers. */
export function randomNotePalette(used?: Iterable<string | undefined>): NotePaletteId {
  const counts = new Map<NotePaletteId, number>(ACTIVE_NOTE_PALETTES.map(id => [id, 0]));
  if (used) for (const id of used) if (counts.has(id as NotePaletteId)) counts.set(id as NotePaletteId, counts.get(id as NotePaletteId)! + 1);
  const min = Math.min(...counts.values());
  const pool = ACTIVE_NOTE_PALETTES.filter(id => counts.get(id) === min);
  return pool[Math.floor(Math.random() * pool.length)]!;
}
/** Stable for old notes too; never derives identity from title or render order. */
export function defaultNotePalette(noteId: string): NotePaletteId {
  let hash = 0;
  for (const character of noteId) hash = (Math.imul(hash, 31) + character.codePointAt(0)!) >>> 0;
  // Keep unpersisted legacy identities on their original colours as the palette grows.
  return LEGACY_NOTE_PALETTES[hash % LEGACY_NOTE_PALETTES.length]!;
}
export type NotePaletteSource = { id: string; paletteId?: string; color?: string };
/** Colour values belong to theme tokens. Existing custom colours remain exact. */
export function resolveNotePalette(theme: Theme, note: NotePaletteSource) {
  const id = isNotePalette(note.paletteId) ? note.paletteId : defaultNotePalette(note.id);
  const token = (name: string) => theme.tokens[`palette-${id}-${name}`] ?? theme.tokens[name]!;
  return { id, accent: note.color || token('primary'), foreground: token('primary-foreground'), pale: token('accent') };
}
/** Both CSS and dynamic chart consumers receive this same resolved theme. */
export function noteTheme(theme: Theme, note: NotePaletteSource): Theme {
  const palette = resolveNotePalette(theme, note);
  return { ...theme, tokens: { ...theme.tokens, primary: palette.accent, 'primary-foreground': palette.foreground,
    accent: palette.pale, ring: palette.accent, 'chart-1': palette.accent,
  } };
}

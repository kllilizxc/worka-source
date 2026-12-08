import { defaultNotePalette, isNotePalette, type NotePaletteId } from '@dsh-workbench/runtime/internal';

/** Each desktop conversation keeps one colour and one mark, wherever it appears: its canvas bubble, the box's tag, the flight between. */
export type ConversationGlyph = 'bubble' | 'orbit' | 'spark' | 'leaf' | 'wave' | 'bolt' | 'home';
const GLYPH_OF: Record<NotePaletteId, ConversationGlyph> = {
  blue: 'bubble', violet: 'orbit', rose: 'spark', green: 'leaf', teal: 'wave', amber: 'bolt',
  orange: 'orbit', fuchsia: 'bubble',
  lime: 'spark', cyan: 'bolt', indigo: 'wave', slate: 'leaf',
};

/** Stable per conversation, never from its title or its place in a list. */
export function conversationIdentity(sessionId: string | undefined, paletteId?: string): { palette: NotePaletteId; glyph: ConversationGlyph } {
  const palette = isNotePalette(paletteId) ? paletteId : defaultNotePalette(sessionId ?? '');
  return { palette, glyph: GLYPH_OF[palette] };
}
export const isConversationGlyph = (value: unknown): value is ConversationGlyph => typeof value === 'string' && (value === 'home' || Object.values(GLYPH_OF).includes(value as ConversationGlyph));

/** Palette tokens are optional in existing and custom themes, just as for notes. */
export const conversationAccent = (palette: NotePaletteId) => `var(--palette-${palette}-primary, var(--primary))`;

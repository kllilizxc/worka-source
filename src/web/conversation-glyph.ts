import type { ConversationGlyph } from './conversation-identity';

export const conversationTailPath = 'M54 6 C42 6 38 17 30 12 C21 6 16 0 9 2 C1 4 -1 14 2 20 C6 26 12 26 17 22 C25 17 26 29 36 30 C43 31 48 30 54 30 Z';
export const conversationFaceColor = (accent: string, paper: string) => `color-mix(in srgb, ${accent} 13%, ${paper})`;

/** One silhouette for the native SVG fallback and every painted identity. */
export const conversationGlyphPath: Record<ConversationGlyph | 'done', string> = {
  home: 'M3 11 12 4l9 7 M5 10v10h14V10 M9 20v-6h6v6',
  done: 'M5 12.5 10 17.5 19 7',
  bubble: 'M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12Z',
  orbit: 'M14.2 12a2.2 2.2 0 1 1-4.4 0 2.2 2.2 0 1 1 4.4 0Z M19.794 7.5a9 4 -30 1 1-15.588 9 9 4 -30 1 1 15.588-9Z',
  spark: 'M12 3v4M12 17v4M3 12h4M17 12h4M6 6l2.5 2.5M15.5 15.5 18 18M18 6l-2.5 2.5M8.5 15.5 6 18',
  leaf: 'M5 19c0-8 5-14 15-14 0 10-6 15-14 15 M5 19c3-5 6-8 10-10',
  wave: 'M3 12h2.5l2-6 3 12 3-9 2 3H21',
  bolt: 'M13 3 5 13.5h6L10 21l8-10.5h-6Z',
};

const outlines = new Map<ConversationGlyph | 'done', Path2D>();

export function paintConversationGlyph(ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D, glyph: ConversationGlyph | 'done', color: string, x: number, y: number, size: number) {
  let path = outlines.get(glyph);
  if (!path) { path = new Path2D(conversationGlyphPath[glyph]); outlines.set(glyph, path); }
  ctx.save();
  ctx.translate(x - size / 2, y - size / 2);
  ctx.scale(size / 24, size / 24);
  ctx.strokeStyle = color;
  ctx.lineWidth = glyph === 'done' ? 2.6 : 2; ctx.lineJoin = 'round'; ctx.lineCap = 'round';
  ctx.stroke(path);
  ctx.restore();
}

export function paintConversationFace(ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D, glyph: ConversationGlyph | undefined, ink: string, fill: string, diameter: number, size: number) {
  const center = diameter / 2;
  ctx.fillStyle = fill;
  ctx.beginPath(); ctx.arc(center, center, center, 0, Math.PI * 2); ctx.fill();
  if (glyph) paintConversationGlyph(ctx, glyph, ink, center, center, size);
}

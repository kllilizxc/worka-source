import { memo, useLayoutEffect, useRef, useState } from 'react';
import type { ConversationGlyph } from './conversation-identity';
import { conversationGlyphPath, paintConversationGlyph, paintConversationFace } from './conversation-glyph';

type IconProps = {
  size?: number; glyph?: ConversationGlyph; pictureTheme?: string;
  diameter?: number; signal?: string; doneLabel?: string;
};

function vector(glyph: ConversationGlyph, size: number, signal?: string, doneLabel?: string) {
  return <><svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth={doneLabel ? 2.6 : 2} strokeLinecap="round" strokeLinejoin="round"
    data-worka-tag-done={doneLabel ? '' : undefined} role={doneLabel ? 'img' : undefined}
    aria-label={doneLabel} aria-hidden={doneLabel ? undefined : true}>
    <path d={conversationGlyphPath[doneLabel ? 'done' : glyph]} />
  </svg>{signal && <i className="conversation-signal" />}</>;
}

/** Keep the signal on its own tiny stamp so its pulse changes opacity without
 * repainting the circle, and the completed check can pop on the stationary face. */
function GlyphPicture({ size, glyph, pictureTheme, diameter = size, signal, doneLabel }: IconProps & { size: number; glyph: ConversationGlyph }) {
  const face = useRef<HTMLCanvasElement>(null), mark = useRef<HTMLCanvasElement>(null);
  const [failed, setFailed] = useState(false);
  useLayoutEffect(() => {
    const canvas = face.current;
    if (!canvas) return;
    const view = canvas.ownerDocument.defaultView!;
    const density = Math.max(3, view.devicePixelRatio || 1);
    function brush(element: HTMLCanvasElement, side: number) {
      const ctx = element.getContext('2d');
      if (!ctx) return;
      element.width = element.height = Math.ceil(density * side);
      ctx.scale(element.width / side, element.height / side);
      return ctx;
    }
    const ctx = brush(canvas, diameter);
    if (!ctx || typeof Path2D !== 'function') { setFailed(true); return; }
    const style = view.getComputedStyle(canvas);
    paintConversationFace(ctx, doneLabel ? undefined : glyph, style.color, style.borderTopColor, diameter, size);
    const state = mark.current;
    if (!state) return;
    const colors = view.getComputedStyle(state);
    const side = doneLabel ? size : parseFloat(colors.width) || 12, ink = brush(state, side);
    if (!ink) { setFailed(true); return; }
    if (doneLabel) paintConversationGlyph(ink, 'done', colors.color, side / 2, side / 2, side);
    else {
      const radius = side / 2;
      ink.fillStyle = colors.borderTopColor;
      ink.beginPath(); ink.arc(radius, radius, radius, 0, Math.PI * 2); ink.fill();
      ink.fillStyle = colors.color;
      ink.beginPath(); ink.arc(radius, radius, radius - 2, 0, Math.PI * 2); ink.fill();
    }
  }, [glyph, size, diameter, pictureTheme, signal, doneLabel]);
  if (failed) return vector(glyph, size, signal, doneLabel);
  return <><canvas ref={face} data-conversation-glyph={glyph} data-conversation-face="" aria-hidden="true"
    style={{ display: 'block', width: diameter, height: diameter, borderColor: 'var(--worka-identity-face, transparent)' }} />
    {doneLabel ? <canvas ref={mark} data-conversation-state="done" data-worka-tag-done="" role="img" aria-label={doneLabel}
      style={{ position: 'absolute', width: size, height: size }} /> :
      signal && <canvas ref={mark} data-conversation-state={signal} className="conversation-signal" aria-hidden="true" />}</>;
}

/** Desktop conversation identity shared by its board entry, carrier and native tag. */
export const ConversationIcon = memo(function ConversationIcon({ size = 18, glyph = 'bubble', pictureTheme, diameter, signal, doneLabel }: IconProps) {
  return pictureTheme === undefined ? vector(glyph, size, signal, doneLabel) :
    <GlyphPicture {...{ size, glyph, pictureTheme, diameter, signal, doneLabel }} />;
});

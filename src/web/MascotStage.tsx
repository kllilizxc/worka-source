import { useEffect, useMemo, useRef, useState } from 'react';
import { MASCOT_COMPOSER_WIDTH } from '../native-conversation-contract';
import type { MascotAppearance } from '../shared/mascot/appearance';
import type { MascotColorScheme, MascotDesignResolver } from '../shared/mascot/renderer';
import type { ConversationRevealMotion } from './conversation-reveal-motion';
import { MascotComposerSurface } from './MascotComposerSurface';
import { MascotBubblePreview } from './MascotBubblePreview';
import { mascotChrome } from './mascot-packs';
import { ui } from './ui-copy';

const WIDEN_MS = 320;

/**
 * A mascot on a small stage, drawn by the same surface as the Home composer: it follows the pointer,
 * blinks, hops when its face is clicked and widens into the full bar. Nothing here sends messages.
 */
export function MascotStage({ appearance, resolver, colorScheme, open, onToggle }: {
  appearance: MascotAppearance; resolver: MascotDesignResolver; colorScheme: MascotColorScheme; open: boolean; onToggle(): void;
}) {
  const stage = useRef<HTMLDivElement>(null);
  const width = useRef<number>(MASCOT_COMPOSER_WIDTH.preview);
  const [hops, setHops] = useState(0);
  // The surface reads the stage element in its own layout effect, which runs before this element's ref is set.
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  // The surface only reads the bar's width from its motion; the stage animates that width itself.
  const motion = useMemo(() => ({
    still: false, onComposerPaint: undefined,
    composerPose: () => ({ width: width.current, shift: 0, inputOpacity: 0, moving: false }),
  }) as unknown as ConversationRevealMotion, []);
  useEffect(() => {
    const element = stage.current;
    if (!element) return;
    const target = open ? Math.max(MASCOT_COMPOSER_WIDTH.preview, Math.min(element.clientWidth - 32, MASCOT_COMPOSER_WIDTH.peek)) : MASCOT_COMPOSER_WIDTH.preview;
    const from = width.current, start = performance.now();
    const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
    let frame = 0;
    const step = (time: number) => {
      const progress = reduced ? 1 : Math.min(1, (time - start) / WIDEN_MS);
      width.current = from + (target - from) * (1 - (1 - progress) ** 3);
      element.dispatchEvent(new Event('worka-reveal-motion'));
      if (progress < 1) frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frame);
  }, [open]);
  const palette = mascotChrome(appearance, colorScheme, resolver).palette;
  return <div ref={stage} className="market-mascot-stage" data-body={appearance.bodyId} data-material={palette.material} data-composer-blur={appearance.composerBlur === false ? 'false' : 'true'}>
    <MascotBubblePreview appearance={appearance} resolver={resolver} colorScheme={colorScheme} />
    <div className="market-mascot-material">
      {mounted && <MascotComposerSurface appearance={appearance} resolver={resolver} colorScheme={colorScheme} panel={stage} frame={null} motion={motion}
        presentation={open ? 'open' : 'rest'} stackHeight={hops * 10} />}
    </div>
    <button type="button" className="market-mascot-face" aria-label={ui("点一下，让它跳")} onClick={() => setHops(count => count + 1)} />
    <button type="button" className="market-mascot-toggle" onClick={onToggle}>{open ? ui("收起") : ui("展开成输入栏")}</button>
  </div>;
}

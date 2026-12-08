import { useCallback, useLayoutEffect, useMemo, useRef, type CSSProperties } from 'react';
import { DEFAULT_MASCOT_APPEARANCE, type MascotAppearance } from '../shared/mascot/appearance';
import { MascotBubbleView } from '../shared/mascot/bubble-view';
import { builtinResolver, type MascotColorScheme, type MascotDesignResolver } from '../shared/mascot/renderer';
import { mascotChrome } from './mascot-packs';
import { ui } from './ui-copy';
import './mascot-bubble-preview.css';

/** Settings and market try-on use the same skin renderer as native messages. */
export function MascotBubblePreview({ appearance, resolver, colorScheme }: {
  appearance: MascotAppearance; resolver: MascotDesignResolver; colorScheme: MascotColorScheme;
}) {
  const surface = useRef<HTMLDivElement>(null);
  const skin = useRef<HTMLSpanElement>(null);
  const renderer = useRef<MascotBubbleView | null>(null);
  const chrome = useMemo(() => mascotChrome(appearance, colorScheme, resolver), [appearance.bodyId, colorScheme, resolver]);
  const body = resolver.body(appearance.bodyId) ?? builtinResolver.body(DEFAULT_MASCOT_APPEARANCE.bodyId)!;
  const painter = body.paint.kind === 'remote' ? body.paint.painter : undefined;
  const measure = useCallback(() => {
    const element = surface.current;
    if (!element) return;
    const radius = parseFloat(element.ownerDocument.defaultView?.getComputedStyle(element).borderTopLeftRadius ?? '') || 0;
    renderer.current?.resize(element.clientWidth, element.clientHeight, radius);
  }, []);

  useLayoutEffect(() => {
    const bubble = chrome.bubble;
    if (!skin.current || !bubble?.paint) {
      renderer.current?.destroy();
      renderer.current = null;
      return;
    }
    if (renderer.current) renderer.current.update(bubble, colorScheme, painter);
    else renderer.current = new MascotBubbleView(skin.current, { bubble, appearance: colorScheme, painter });
    measure();
  }, [chrome.bubble, colorScheme, painter, measure]);

  useLayoutEffect(() => {
    const element = surface.current;
    if (!element) return;
    const Resize = element.ownerDocument.defaultView?.ResizeObserver;
    const observer = Resize ? new Resize(measure) : undefined;
    observer?.observe(element);
    return () => {
      observer?.disconnect();
      renderer.current?.destroy();
      renderer.current = null;
    };
  }, [measure]);

  return <div ref={surface} className="mascot-bubble-preview" aria-label={ui('气泡预览')} style={{
    '--mascot-preview-fill': chrome.bubble?.tone.surface ?? `color-mix(in srgb, ${chrome.palette.surface} var(--ui-composer-tint-strength, 6%), var(--background))`,
    '--mascot-preview-text': chrome.bubble?.tone.text ?? 'var(--foreground)',
  } as CSSProperties}>
    <span ref={skin} className="mascot-bubble-preview-skin" aria-hidden="true" />
    <span>{ui('先把重要的事做好，其余的可以慢慢来。')}</span>
  </div>;
}

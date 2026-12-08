import { useEffect, useState } from 'react';
import type { NoteIcon as NoteIconValue } from '@dsh-workbench/runtime/internal';

/** Shared palettes, one per listing, so the store reads as colourful tiles rather than grey squares. */
const PALETTES = ['primary', 'violet', 'teal', 'amber', 'rose'] as const;
export const marketPalette = (id: string) => {
  let hash = 0;
  for (const char of id) hash = (hash * 31 + char.charCodeAt(0)) | 0;
  return PALETTES[Math.abs(hash) % PALETTES.length]!;
};

/**
 * A listing's app icon: its emoji or SVG on a palette tile. Remote SVGs can be unreachable
 * or slow over weak/corporate links, so show the first-letter glyph until the SVG actually loads.
 */
export function MarketAppIcon({ id, name, icon, size = 'md' }: { id: string; name: string; icon?: NoteIconValue | null; size?: 'sm' | 'md' | 'lg' | 'xl' }) {
  const src = icon?.type === 'svg' ? icon.src : undefined;
  const immediate = Boolean(src && (src.startsWith('data:') || src.startsWith('/')));
  const [readySrc, setReadySrc] = useState<string | undefined>(immediate ? src : undefined);
  const [failedSrc, setFailedSrc] = useState<string | undefined>();
  useEffect(() => {
    if (!src) return;
    if (src.startsWith('data:') || src.startsWith('/')) { setReadySrc(src); return; }
    if (typeof Image === 'undefined') { setReadySrc(src); return; }
    let live = true;
    const probe = new Image();
    probe.onload = () => { if (live) setReadySrc(src); };
    probe.onerror = () => { if (live) setFailedSrc(src); };
    probe.src = src;
    return () => { live = false; };
  }, [src]);
  const letter = [...name.trim()][0] ?? '·';
  const canShowSvg = icon?.type === 'svg' && failedSrc !== icon.src && (immediate || readySrc === icon.src);
  const glyph = icon?.type === 'emoji' ? <span className="market-app-emoji">{icon.value}</span>
    : canShowSvg ? (icon.monochrome
      ? <span className="market-app-mask" style={{ mask: `url("${icon.src}") center / contain no-repeat`, WebkitMask: `url("${icon.src}") center / contain no-repeat` }} />
      : <img src={icon.src} alt="" draggable={false} onError={() => setFailedSrc(icon.src)} />)
      : <span className="market-app-letter">{letter}</span>;
  return <span className="market-app" data-size={size} data-palette={marketPalette(id)} aria-hidden="true">{glyph}</span>;
}

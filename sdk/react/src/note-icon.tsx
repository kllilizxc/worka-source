import { useEffect, useState, type CSSProperties } from 'react';
import type { NoteIcon as Icon } from '@dsh-workbench/runtime/view';

/** SVG stays in image context; monochrome masks inherit the surrounding text color. */
export function NoteIcon({ icon, size = 18, className, style }: { icon?: Icon; size?: number; className?: string; style?: CSSProperties }) {
  const box: CSSProperties = { display: 'inline-block', width: size, height: size, flexShrink: 0, verticalAlign: 'middle', ...style };
  // A remote icon that cannot load falls back to the default glyph instead of a broken image or an empty tile.
  const src = icon?.type === 'svg' ? icon.src : undefined;
  const [failed, setFailed] = useState<string | undefined>();
  useEffect(() => {
    if (!src || typeof Image === 'undefined') return;
    let live = true;
    const probe = new Image();
    probe.onerror = () => { if (live) setFailed(src); };
    probe.src = src;
    return () => { live = false; };
  }, [src]);
  if (icon?.type === 'emoji') return <span aria-hidden="true" className={className} style={{ ...box, fontSize: size, lineHeight: 1 }}>{icon.value}</span>;
  if (icon?.type === 'svg' && failed !== icon.src) {
    if (icon.monochrome) return <span aria-hidden="true" className={className} style={{ ...box, backgroundColor: 'currentColor', mask: `url("${icon.src}") center / contain no-repeat`, WebkitMask: `url("${icon.src}") center / contain no-repeat` }} />;
    return <img alt="" className={className} src={icon.src} width={size} height={size} style={{ ...box, objectFit: 'contain' }} />;
  }
  return <svg aria-hidden="true" className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" style={box}><rect x="4" y="3" width="16" height="18" rx="2" /><path d="M8 8h8M8 12h8M8 16h5" /></svg>;
}

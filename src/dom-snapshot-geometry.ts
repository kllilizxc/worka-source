import type { CommentRect } from './comment-contract';

export function intersectSnapshotRect(a: CommentRect, b: CommentRect): CommentRect | undefined {
  const x = Math.max(a.x, b.x), y = Math.max(a.y, b.y);
  const width = Math.min(a.x + a.width, b.x + b.width) - x;
  const height = Math.min(a.y + a.height, b.y + b.height) - y;
  return width > 0 && height > 0 ? { x, y, width, height } : undefined;
}

/** Limit iframe work to pixels that survive the document's clipping ancestors. */
export function visibleSnapshotRect(element: Element, selection: CommentRect): CommentRect | undefined {
  const view = element.ownerDocument.defaultView!;
  if (view.getComputedStyle(element).visibility !== 'visible') return;
  let visible = intersectSnapshotRect(element.getBoundingClientRect(), selection);
  for (let node: Element | null = element; node && visible; node = node.parentElement) {
    const style = view.getComputedStyle(node);
    if (style.display === 'none' || style.opacity === '0' || style.contentVisibility === 'hidden') return;
    const box = node.getBoundingClientRect();
    const layout = node as HTMLElement;
    const sx = layout.offsetWidth ? box.width / layout.offsetWidth : 1;
    const sy = layout.offsetHeight ? box.height / layout.offsetHeight : 1;
    if (node !== element && (style.overflowX !== 'visible' || style.overflowY !== 'visible')) {
      const padding = { x: box.x + layout.clientLeft * sx, y: box.y + layout.clientTop * sy,
        width: layout.clientWidth * sx, height: layout.clientHeight * sy };
      visible = intersectSnapshotRect(visible, {
        x: style.overflowX === 'visible' ? visible.x : padding.x,
        y: style.overflowY === 'visible' ? visible.y : padding.y,
        width: style.overflowX === 'visible' ? visible.width : padding.width,
        height: style.overflowY === 'visible' ? visible.height : padding.height,
      });
      if (!visible) return;
    }
    const inset = /^inset\((.*?)\)$/.exec(style.clipPath)?.[1]?.split(/\s+round\s+/)[0]?.trim().split(/\s+/);
    if (!inset || !inset.every(value => /^-?[\d.]+(?:px|%)?$/.test(value))) continue;
    const [top, right = top, bottom = top, left = right] = inset;
    const length = (value: string, extent: number, scale: number) => parseFloat(value) * (value.endsWith('%') ? extent / 100 : scale);
    const x = box.x + length(left!, box.width, sx), y = box.y + length(top!, box.height, sy);
    visible = intersectSnapshotRect(visible, { x, y,
      width: box.x + box.width - length(right!, box.width, sx) - x,
      height: box.y + box.height - length(bottom!, box.height, sy) - y });
  }
  return visible;
}

/** Convert a visible parent rectangle into the iframe's unscaled content viewport. */
export function frameSnapshotRect(frame: HTMLIFrameElement, visible: CommentRect): CommentRect | undefined {
  const box = frame.getBoundingClientRect();
  const sx = box.width / frame.offsetWidth, sy = box.height / frame.offsetHeight;
  const content = { x: box.x + frame.clientLeft * sx, y: box.y + frame.clientTop * sy,
    width: frame.clientWidth * sx, height: frame.clientHeight * sy };
  const clip = intersectSnapshotRect(visible, content);
  if (!clip) return;
  return { x: (clip.x - content.x) / sx, y: (clip.y - content.y) / sy, width: clip.width / sx, height: clip.height / sy };
}

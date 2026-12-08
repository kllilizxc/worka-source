import type { Rgba, SceneNote } from './protocol';

const cssColor = ([r, g, b, a]: Rgba) => `rgba(${r * 255}, ${g * 255}, ${b * 255}, ${a})`;

/** Rasterize the host-owned identity, overview or initialization presentation. */
export function bitmapLabel(note: SceneNote, overview: boolean, ink: Rgba, dpr: number, icon?: ImageBitmap, status?: string, muted: Rgba = ink) {
  const loading = overview && note.loading && !status && !note.authoringLabel;
  const name = note.name ?? '', size = loading ? 18 : overview ? 16 : 20;
  const summary = overview ? status ?? (loading ? undefined : note.summary) : undefined;
  const canvas = new OffscreenCanvas(1, 1), ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Card label canvas unavailable');
  const titleFont = loading ? '600 14px system-ui, sans-serif' : `700 ${size}px system-ui, sans-serif`;
  ctx.font = titleFont;
  const width = Math.max(1, Math.ceil(overview ? Math.min(note.width, 1024) : Math.min(640, ctx.measureText(name).width + size + 44)));
  const height = overview ? Math.max(1, Math.min(note.height, loading ? 140 : 120)) : size + 24;
  const scale = Math.min(3, Math.max(1, dpr));
  canvas.width = Math.ceil(width * scale);
  canvas.height = Math.ceil(height * scale);
  ctx.scale(scale, scale);
  const left = loading ? 16 : 12, top = overview ? 16 : 12;
  const iconTop = loading ? top + 2 : top;
  const hasIcon = !loading || Boolean(note.icon);
  ctx.fillStyle = ctx.strokeStyle = cssColor(ink);
  ctx.textBaseline = 'middle';
  if (icon && hasIcon) {
    ctx.drawImage(icon, left, iconTop, size, size);
    if (note.icon?.type === 'svg' && note.icon.monochrome) {
      ctx.globalCompositeOperation = 'source-in';
      ctx.fillRect(left, iconTop, size, size);
      ctx.globalCompositeOperation = 'source-over';
    }
  } else if (note.icon?.type === 'emoji') {
    ctx.font = `${size}px system-ui`;
    ctx.fillText(note.icon.value, left, iconTop + size / 2, size);
  } else if (hasIcon) {
    ctx.lineWidth = 1.5;
    ctx.strokeRect(left + 2, iconTop + 1, size - 4, size - 2);
    for (const line of [0.3, 0.5, 0.7]) ctx.fillRect(left + 5, iconTop + size * line, size - 10, 1);
  }
  ctx.font = titleFont;
  const rightPad = loading ? 36 : left;
  const titleLeft = hasIcon ? left + size + (loading ? 8 : 10) : left;
  ctx.fillText(name, titleLeft, loading ? top + 11 : top + size / 2, Math.max(24, width - titleLeft - rightPad));
  if (loading) {
    // Draw a quiet top-right concentric loading ring instead of skeleton bars.
    const cx = width - 20, cy = top + 11, r = 5.5;
    ctx.save();
    ctx.lineWidth = 1.5;
    ctx.lineCap = 'round';
    ctx.strokeStyle = cssColor([muted[0], muted[1], muted[2], muted[3] * .18]);
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.stroke();
    ctx.strokeStyle = cssColor([muted[0], muted[1], muted[2], muted[3] * .62]);
    ctx.beginPath();
    ctx.arc(cx, cy, r, -Math.PI * 0.5, Math.PI * 0.08);
    ctx.stroke();
    ctx.restore();
  }
  if (summary) {
    ctx.fillStyle = cssColor(ink);
    ctx.font = '13px system-ui, sans-serif';
    ctx.globalAlpha = loading ? 0.65 : 0.8;
    let line = '', y = top + size + 18;
    for (const char of summary.slice(0, 500)) {
      if (char === '\n' || ctx.measureText(line + char).width > width - left * 2) {
        ctx.fillText(line, left, y);
        y += 20;
        if (y >= height - 8) { line = ''; break; }
        line = '';
      }
      if (char !== '\n') line += char;
    }
    if (line) ctx.fillText(line, left, y);
  }
  return { bitmap: canvas.transferToImageBitmap(), width, height };
}

/** A static unfinished label and conversation entry over the inert candidate preview. */
export function bitmapAuthoringStatus(note: SceneNote, ink: Rgba, paper: Rgba, dpr: number) {
  const width = Math.max(1, note.width), height = 40, scale = Math.min(3, Math.max(1, dpr));
  const canvas = new OffscreenCanvas(Math.ceil(width * scale), Math.ceil(height * scale));
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Authoring status canvas unavailable');
  ctx.scale(scale, scale);
  ctx.font = '500 13px system-ui, sans-serif';
  ctx.textBaseline = 'middle';
  const text = note.authoringLabel ?? '';
  const totalWidth = Math.min(width - 12, Math.max(42, ctx.measureText(text).width + 24));
  const left = (width - totalWidth) / 2;
  ctx.fillStyle = cssColor(paper);
  ctx.globalAlpha = .84;
  ctx.beginPath(); ctx.roundRect(left, 2, totalWidth, height - 4, 18); ctx.fill();
  ctx.globalAlpha = 1;
  ctx.fillStyle = cssColor(ink);
  ctx.textAlign = 'center';
  ctx.fillText(text, width / 2, height / 2, Math.max(1, totalWidth - 24));
  return { bitmap: canvas.transferToImageBitmap(), width, height };
}

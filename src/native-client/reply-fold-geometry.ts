/** Geometry from the approved bubble-edge prototype. The native bubble owns its
 * fill, shadow and source arrow; this module only supplies the body and edge. */
interface ReplyFoldBubbleGeometry {
  readonly body: string;
  readonly rail: string;
  readonly railStart: number;
  readonly railEnd: number;
}

const clamp = (value: number) => Math.max(0, Math.min(1, value));
const smooth = (value: number) => {
  const t = clamp(value);
  return t * t * t * (10 + t * (-15 + 6 * t));
};
const number = (value: number) => Number(value.toFixed(3));
const xy = (x: number, y: number) => `${number(x)},${number(y)}`;

/** One line uses half the approved 24px spring; two or more lines use 28px.
 * Interpolate from the live, unscaled height so folds and reversals stay smooth. */
export function replyFoldCollapsedSpan(height: number, lineHeight = 24, padding = 24): number {
  const line = Number.isFinite(lineHeight) && lineHeight > 0 ? lineHeight : 24;
  return Math.min(Math.max(0, height - 16), 12 + 16 * smooth((height - padding - line) / line));
}

/** The two end fades become a full-edge triangular fade as the reply opens.
 * Return normalized alpha; the SVG path owns the common overall opacity. */
export function replyFoldRailOpacity(offset: number, progress: number): number {
  if (!Number.isFinite(offset) || !Number.isFinite(progress)) return 0;
  const t = clamp(offset);
  const p = clamp(progress);
  const collapsed = smooth(t / 0.22) * smooth((1 - t) / 0.22);
  const expanded = 1 - Math.abs(2 * t - 1);
  return clamp(collapsed + (expanded - collapsed) * p);
}

export function replyFoldBubbleGeometry(
  width: number,
  height: number,
  progress: number,
  radius: number,
  collapsedSpan = replyFoldCollapsedSpan(height),
): ReplyFoldBubbleGeometry {
  if (![width, height, progress, radius, collapsedSpan].every(Number.isFinite) || width <= 0 || height <= 0) {
    return { body: '', rail: '', railStart: 0, railEnd: 0 };
  }
  const p = clamp(progress);
  const r = Math.max(0, Math.min(radius, width / 2, height / 2));
  const closed = Math.max(0, Math.min(collapsedSpan, height - 16));
  const span = closed + (Math.max(0, height - 24) - closed) * p;
  const start = (height - span) / 2;
  const end = start + span;
  const springStart = (height - closed) / 2;
  const springEnd = springStart + closed;
  const amplitude = 1.45 * (1 - p);
  const roundedX = (y: number) => {
    const shoulder = Math.max(r - y, y - (height - r), 0);
    return width - r + Math.sqrt(Math.max(0, r * r - shoulder * shoulder));
  };
  const wave = (y: number) => {
    if (!closed || y <= springStart || y >= springEnd) return 0;
    const t = (y - springStart) / closed;
    const envelope = smooth(t / 0.23) * (1 - smooth((t - 0.77) / 0.23));
    // Fixed pitch and center phase preserve a visible bend on the 12px spring.
    // Opening extends the tails, without multiplying coils along a tall reply.
    return amplitude * Math.sin((y - height / 2) * Math.PI * 2 / 7.2) * envelope;
  };
  const edgeX = (y: number) => roundedX(y) + wave(y);

  const body = [
    `M${xy(r, 0)}H${number(width - r)}`,
    springStart < r
      ? `A${xy(r, r)} 0 0 1 ${xy(roundedX(springStart), springStart)}`
      : `A${xy(r, r)} 0 0 1 ${xy(width, r)}V${number(springStart)}`,
  ];
  if (closed > 0) {
    for (let i = 0; i <= 144; i++) {
      const y = springStart + closed * i / 144;
      body.push(`L${xy(edgeX(y), y)}`);
    }
  }
  body.push(
    `${springEnd < height - r ? `V${number(height - r)}` : ''}A${xy(r, r)} 0 0 1 ${xy(width - r, height)}`,
    `H${number(r)}A${xy(r, r)} 0 0 1 ${xy(0, height - r)}`,
    `V${number(r)}A${xy(r, r)} 0 0 1 ${xy(r, 0)}Z`,
  );

  if (span < 1) return { body: body.join(''), rail: '', railStart: start, railEnd: end };

  // Keep dense samples in the small spring as its straight tails grow, with
  // bounded work even for very long transcripts.
  const samples = new Set<number>();
  for (let i = 0; i <= 160; i++) samples.add(start + span * i / 160);
  if (p < 1) {
    for (let i = 0; i <= 160; i++) {
      const y = springStart + closed * i / 160;
      if (y > start && y < end) samples.add(y);
    }
  }
  const points: Array<{ x: number; y: number; half: number }> = [];
  for (const y of [...samples].sort((a, b) => a - b)) {
    const t = (y - start) / span;
    const collapsedWidth = 1.15 + 0.5 * Math.cos(Math.PI * t) ** 2;
    const expandedWidth = 1.8 * (0.5 + 0.4 * Math.sin(Math.PI * t) ** 2);
    points.push({
      // The closed ends follow the real shoulders; the expanded rail is
      // straight at the right boundary even when its ends enter those corners.
      x: edgeX(y) + (width - roundedX(y)) * p,
      y,
      half: 1.4 * (collapsedWidth + (expandedWidth - collapsedWidth) * p) / 2,
    });
  }
  const left: string[] = [];
  const right: string[] = [];
  for (let i = 0; i < points.length; i++) {
    const point = points[i]!;
    const before = points[Math.max(0, i - 1)]!;
    const after = points[Math.min(points.length - 1, i + 1)]!;
    const dx = after.x - before.x;
    const dy = after.y - before.y;
    const length = Math.hypot(dx, dy) || 1;
    // Project the existing normal thickness onto horizontal sections. Keeping
    // each section at its own y avoids folded inner edges on the tighter pitch.
    const half = point.half * length / (dy || 1);
    left.push(xy(point.x - half, point.y));
    right.push(xy(point.x + half, point.y));
  }
  const cap = number(points[0]!.half);
  const rail = `M${left.join('L')}A${cap},${cap} 0 0 0 ${right.at(-1)}L${right.reverse().slice(1).join('L')}A${cap},${cap} 0 0 0 ${left[0]}Z`;
  return { body: body.join(''), rail, railStart: start, railEnd: end };
}

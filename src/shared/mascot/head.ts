/** Host-smoothed direction, after reduced-motion and expanded-composer weighting. */
export interface MascotHeadPose { x: number; y: number }

/** Angles are degrees; offsets and curvature are in the shared 64×56 face units. */
export function mascotHeadGeometry(head?: MascotHeadPose) {
  const x = Number.isFinite(head?.x) ? Math.max(-1, Math.min(1, head!.x)) : 0;
  const y = Number.isFinite(head?.y) ? Math.max(-1, Math.min(1, head!.y)) : 0;
  const yaw = x * 7, pitch = y ? -y * 4 : 0;
  const dx = x ? Math.sin(yaw * Math.PI / 180) * 16 : 0;
  const dy = y ? -Math.sin(pitch * Math.PI / 180) * 16 : 0;
  return { yaw, pitch, offsetX: dx + x, offsetY: dy + y * .7, curveX: dx * 1.6, curveY: dy * 1.6 };
}

export interface MascotEyeCurve { x: number; y: number; thought?: number }
export interface MascotEyeCurveCache {
  width: number; height: number;
  scale: number; left: number; top: number;
  x: number; y: number; thought: number;
  indices: Int32Array;
  weights: Float32Array;
  output: ImageData;
}

/**
 * Curve a freshly drawn eye canvas in place. The same self-contained function is
 * embedded in the pack worker, where the transferred canvas is owned. No DOM,
 * animation clock or design-specific knowledge enters the pixel operation.
 *
 * The existing face translation supplies centre depth. For u=x-32, v=y-28,
 * r²=(u/32)²+(v/28)², this adds x'=x-curve.x*r², y'=y-curve.y*r².
 * Inverse sampling has no mesh seams. Premultiplied-alpha interpolation preserves
 * light eyes and soft glows against transparent pixels. Reuse storage across
 * poses; only the inverse map changes when the head moves.
 */
export function curveMascotEyes(
  ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
  curve: MascotEyeCurve,
  transform: readonly [number, number, number, number, number, number],
  previous?: MascotEyeCurveCache,
): MascotEyeCurveCache | undefined {
  const thought = Math.round(Math.max(0, Math.min(1, curve.thought ?? 0)) * 100) / 100;
  if (Math.abs(curve.x) + Math.abs(curve.y) < .004 && !thought) return previous;
  const width = ctx.canvas.width, height = ctx.canvas.height;
  const scale = transform[0], left = transform[4], top = transform[5];
  if (!width || !height || !(scale > 0)) return previous;
  const cache = previous?.width === width && previous.height === height ? previous : {
    width, height, scale: 0, left: 0, top: 0, x: NaN, y: NaN, thought: 0,
    indices: new Int32Array(width * height * 4),
    weights: new Float32Array(width * height * 4),
    output: ctx.createImageData(width, height),
  };
  const { indices, weights } = cache;
  const qx = Math.round(curve.x * 50) / 50, qy = Math.round(curve.y * 50) / 50;
  const source = ctx.getImageData(0, 0, width, height).data;
  // The pack ABI has no eye-count/eye-position metadata. Infer contiguous
  // horizontal eye regions from the already-painted alpha channel, never IDs.
  // A single region (iris/cross/custom) gets one uniform squash; separated
  // regions get opposing scales about their own centres. Ignore faint glow
  // and tiny gaps, and use nearest-region transforms in transparent gaps.
  const eyes: { left: number; right: number; top: number; bottom: number; center: number; pivot: number; sy: number }[] = [];
  if (thought) {
    for (let i = 0; i < width; i++) {
      let first = height, last = -1;
      for (let j = 0; j < height; j++) if (source[(j * width + i) * 4 + 3]! >= 64) { first = Math.min(first, j); last = j; }
      if (last < 0) continue;
      const eye = eyes[eyes.length - 1];
      if (eye && i - eye.right <= Math.max(1, Math.ceil(2 * scale))) {
        eye.right = i; eye.top = Math.min(eye.top, first); eye.bottom = Math.max(eye.bottom, last);
      } else eyes.push({ left: i, right: i, top: first, bottom: last, center: i, pivot: 0, sy: 1 });
    }
    for (const eye of eyes) { eye.center = (eye.left + eye.right) / 2; eye.pivot = ((eye.top + eye.bottom + 1) / 2 - top) / scale - 28; }
    const first = eyes[0]?.center ?? 0, last = eyes[eyes.length - 1]?.center ?? first;
    for (const eye of eyes) {
      const side = last > first ? 2 * (eye.center - first) / (last - first) - 1 : 0;
      eye.sy = 1 - thought * (.19 + .31 * side);
    }
  }
  // The gaze can change the detected eye bounds, so regenerate the inverse
  // map during this brief expression. The buffers remain the existing ones.
  if (thought || cache.thought !== thought || cache.scale !== scale || cache.left !== left || cache.top !== top || cache.x !== qx || cache.y !== qy) {
    weights.fill(0);
    const ix2 = 1 / (32 * 32), iy2 = 1 / (28 * 28);
    const quadratic = qx * qx * ix2 + qy * qy * iy2;
    let p = 0;
    for (let j = 0; j < height; j++) {
      const projectedV = (j + .5 - top) / scale - 28;
      let eyeIndex = 0;
      for (let i = 0; i < width; i++, p += 4) {
        const u = (i + .5 - left) / scale - 32;
        while (eyeIndex + 1 < eyes.length && i > (eyes[eyeIndex]!.right + eyes[eyeIndex + 1]!.left) / 2) eyeIndex++;
        const eye = eyes[eyeIndex];
        const v = eye ? eye.pivot + (projectedV - eye.pivot) / eye.sy : projectedV;
        const linear = 1 - 2 * (u * qx * ix2 + v * qy * iy2);
        const radial = u * u * ix2 + v * v * iy2;
        const discriminant = linear * linear - 4 * quadratic * radial;
        if (discriminant < 0 || linear <= 0) continue;
        const r2 = 2 * radial / (linear + Math.sqrt(discriminant));
        const sx = (u + qx * r2 + 32) * scale + left - .5;
        const sy = (v + qy * r2 + 28) * scale + top - .5;
        const x = Math.floor(sx), y = Math.floor(sy);
        const fx = sx - x, fy = sy - y;
        if (x < -1 || x >= width || y < -1 || y >= height) continue;
        for (let corner = 0; corner < 4; corner++) {
          const dx = corner & 1, dy = corner >> 1;
          const nx = x + dx, ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
          indices[p + corner] = (ny * width + nx) * 4;
          weights[p + corner] = (dx ? fx : 1 - fx) * (dy ? fy : 1 - fy);
        }
      }
    }
    cache.scale = scale; cache.left = left; cache.top = top;
    cache.x = qx; cache.y = qy; cache.thought = thought;
  }
  const output = cache.output.data;
  output.fill(0);
  for (let p = 0; p < output.length; p += 4) {
    const i0 = indices[p]!, i1 = indices[p + 1]!, i2 = indices[p + 2]!, i3 = indices[p + 3]!;
    if ((source[i0 + 3]! | source[i1 + 3]! | source[i2 + 3]! | source[i3 + 3]!) === 0) continue;
    const a0 = source[i0 + 3]! * weights[p]!, a1 = source[i1 + 3]! * weights[p + 1]!;
    const a2 = source[i2 + 3]! * weights[p + 2]!, a3 = source[i3 + 3]! * weights[p + 3]!;
    const alpha = a0 + a1 + a2 + a3;
    if (alpha < .001) continue;
    const inverse = 1 / alpha;
    output[p] = (source[i0]! * a0 + source[i1]! * a1 + source[i2]! * a2 + source[i3]! * a3) * inverse;
    output[p + 1] = (source[i0 + 1]! * a0 + source[i1 + 1]! * a1 + source[i2 + 1]! * a2 + source[i3 + 1]! * a3) * inverse;
    output[p + 2] = (source[i0 + 2]! * a0 + source[i1 + 2]! * a1 + source[i2 + 2]! * a2 + source[i3 + 2]! * a3) * inverse;
    output[p + 3] = alpha;
  }
  ctx.putImageData(cache.output, 0, 0);
  return cache;
}

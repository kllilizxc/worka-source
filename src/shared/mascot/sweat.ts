/** One alternating pair, followed by a quiet interval. All time is supplied by the owner. */
export const MASCOT_SWEAT_INTERVAL_MS = 3200;
export const MASCOT_SWEAT_ACTIVE_MS = 635;
/** Independent of the overflow promised to body/eye design packs. */
export const MASCOT_SWEAT_OVERFLOW = Object.freeze({ side: 24, top: 20 });

const clamp = (value: number) => Math.max(0, Math.min(1, value));
const ease = (value: number) => { const t = clamp(value); return t * t * (3 - 2 * t); };

function drop(c: CanvasRenderingContext2D, x: number, y: number, rx: number, ry: number,
  tail: number, bend: number, rotation: number, alpha = 1): void {
  if (alpha < .008 || rx < .1 || ry < .1) return;
  c.save(); c.translate(x, y); c.rotate(rotation); c.globalAlpha *= clamp(alpha);
  c.beginPath(); c.moveTo(-rx - tail, bend);
  c.bezierCurveTo(-rx - tail * .15, -ry * .552 + bend * .65, -rx * .552, -ry, 0, -ry);
  c.bezierCurveTo(rx * .552, -ry, rx, -ry * .552, rx, 0);
  c.bezierCurveTo(rx, ry * .552, rx * .552, ry, 0, ry);
  c.bezierCurveTo(-rx * .552, ry, -rx - tail * .5, ry * .552 + bend * .65, -rx - tail, bend);
  c.closePath(); c.fill(); c.restore();
}

/** The confirmed elastic pair in 64×56 face units, with no body/eye or scheduling ownership. */
export function drawMascotSweat(c: CanvasRenderingContext2D, timeMs: number, dark = false): void {
  if (!Number.isFinite(timeMs) || timeMs < 0) return;
  const localMs = timeMs % MASCOT_SWEAT_INTERVAL_MS;
  if (localMs >= MASCOT_SWEAT_ACTIVE_MS) return;
  // Keep the prototype's second-based curve math, including its preparation boundary.
  const time = timeMs / 1000, interval = MASCOT_SWEAT_INTERVAL_MS / 1000;
  const burst = Math.floor(time / interval), side = burst % 2 === 0 ? 1 : -1;
  const local = time % interval;
  c.save();
  c.fillStyle = dark ? '#a0cee1' : '#85b9cf';
  for (let i = 0; i < 2; i++) {
    const age = local - i * .085, prep = .08, flight = i === 0 ? .54 : .47;
    if (age < 0 || age >= prep + flight) continue;
    const radius = i === 0 ? 2.7 : 1.85;
    const originX = side === 1 ? 62.5 : 1.5, originY = i === 0 ? 10 : 3.5;
    if (age < prep) {
      const p = age / prep, press = ease(p), appear = .3 + .7 * ease(p / .7);
      const angle = side === 1 ? -.62 : Math.PI + .62;
      drop(c, originX - side * .85 * press, originY + .5 * press,
        radius * (1 - .25 * press) * appear, radius * (.76 + .48 * press) * appear,
        .35 * appear, -side * .15 * appear, angle, ease(p / .35));
      continue;
    }
    const u = (age - prep) / flight, distance = i === 0 ? 17.5 : 14.5;
    const rise = i === 0 ? 10 : 12.5, fall = i === 0 ? 3 : 2;
    const travel = 1 - Math.pow(1 - u, 2.25), arc = Math.PI * .78;
    const x = originX - side * .85 + side * distance * travel;
    const y = originY + .5 - rise * Math.sin(arc * u) + fall * u * u;
    const vx = side * distance * 2.25 * Math.pow(1 - u, 1.25);
    const vy = -rise * arc * Math.cos(arc * u) + 2 * fall * u;
    const angle = Math.atan2(vy, vx);
    const snap = Math.exp(-Math.pow((u - .16) / .14, 2));
    const settle = Math.exp(-Math.pow((u - .49) / .13, 2));
    const stretch = 1 + .38 * snap - .12 * settle;
    const release = ease(u / .075);
    const size = 1 - ease((u - .68) / .32);
    const tail = (.35 * (1 - release) + (.55 + radius * 1.25 * snap) * release) * (1 - ease((u - .3) / .35)) * size;
    const bend = -side * (.15 * (1 - release) + radius * .44 * snap * release) * size;
    const alpha = 1 - ease((u - .86) / .14);
    drop(c, x, y, radius * (.75 * (1 - release) + stretch * release) * size,
      radius * (1.24 * (1 - release) + release / Math.sqrt(stretch)) * size,
      tail, bend, angle, alpha);
  }
  c.restore();
}

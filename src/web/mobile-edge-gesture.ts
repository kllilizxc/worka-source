export type MobilePull = {
  distance: number;
  velocity: number;
  driftX?: number;
  startX?: number;
};
export type MobilePullEnd = {
  distance: number;
  velocity: number;
  cancelled: boolean;
};

/** Ignore a thumb's initial wobble, then commit to one axis for this contact. */
export function mobilePullIntent(dx: number, dy: number): 'pending' | 'accept' | 'reject' {
  if (Math.hypot(dx, dy) < 8) return 'pending';
  if (dy < 0 || Math.abs(dx) > Math.abs(dy) * 1.25) return 'reject';
  return dy > Math.abs(dx) * 1.25 ? 'accept' : 'pending';
}

/** A deliberate distance or a short, fast downstroke closes. Reversing upward
 * is an explicit change of mind, even after crossing the distance threshold. */
export function shouldDismissMobilePull(distance: number, velocity: number, height: number) {
  if (velocity < -120) return false;
  return distance >= Math.min(108, Math.max(68, height * .14))
    || distance >= 20 && velocity >= 360
    || distance >= 48 && velocity >= 180;
}

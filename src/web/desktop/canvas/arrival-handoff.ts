/** Keep the worker tag until the final DOM capture is actually being shown.
 * During a wash handoff the incoming picture fades in, so fade the worker's
 * coincident tag out at the same rate. */
export function arrivalHandoffOpacity(capture: number | undefined, target: number | undefined, obscured: boolean, incomingOpacity: number) {
  if (capture === undefined || target === undefined || capture < target || obscured) return 1;
  return Math.max(0, Math.min(1, 1 - incomingOpacity));
}

/** The outgoing tag and incoming tag can be mixed only when this capture is
 * actually visible. Earlier captures and hidden slide phases keep the tag. */
export function arrivalHandoffMix(capture: number | undefined, target: number | undefined, obscured: boolean, incomingOpacity: number) {
  if (capture === undefined || target === undefined || capture < target || obscured) return undefined;
  return Math.max(0, Math.min(1, incomingOpacity));
}

/** Attempt every release, including when a provider's disposer fails. */
export function releaseSubscriptions(stops: (() => void)[]) {
  const errors: unknown[] = [];
  for (const stop of stops.splice(0).reverse()) {
    try { stop(); } catch (error) { errors.push(error); }
  }
  if (errors.length) throw new AggregateError(errors, 'Resource subscription cleanup failed');
}

/** Subscriber notification for the page controller's observable sources. */

/**
 * Call every subscriber; one throwing subscriber must not skip the rest.
 * @param listeners - current subscribers; copied before dispatch.
 * @param label - diagnostic owner named in the error log.
 */
export function notifySubscribers(listeners: ReadonlySet<() => void>, label: string): void {
  const report = (error: unknown): void => {
    // Diagnostics must not interrupt ownership changes or other subscribers.
    try { console.error(`client-modules: ${label} subscriber failed`, error) } catch {}
  }
  for (const listener of [...listeners]) {
    // Async functions are assignable to () => void; contain their rejection too.
    try { void Promise.resolve(listener()).catch(report) } catch (error) { report(error) }
  }
}

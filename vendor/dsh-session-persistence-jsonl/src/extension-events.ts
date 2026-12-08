import { KNOWN_SESSION_EVENT_TYPES, type SessionEvent } from '@deepseek-ai/dsh-session'
import { eventLines } from './format.ts'

/** Workers have separate module state; inherit only event types registered by the host. */
export function installWorkerEventTypes(types: readonly string[]): void {
  const known = KNOWN_SESSION_EVENT_TYPES as Set<string>
  for (const type of types) known.add(type)
}

/** Informational events whose physical rows may be ignored by older readers. */
export function isInformationalEvent(type: string): boolean {
  return type === 'suggest-prompt/request' || type === 'suggest-prompt/suggested'
}

/** Persist only these known informational extension records as safe to ignore.
 * The pinned public Session.append API cannot set the envelope marker.
 */
export function informationalEventLines(events: readonly SessionEvent[]): string {
  return eventLines(events.map(event => {
    const type: string = event.type
    return isInformationalEvent(type)
      ? { ...event, ignorable: true as const } : event
  }))
}

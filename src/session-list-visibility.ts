import type { SessionRef } from './core/types';

/** Internal runs and superseded handoffs are not person-facing conversations. */
export function isListedSession(session: SessionRef): boolean {
  return !session.purpose && !session.archived && !session.continuationPending && !session.continuedToSessionId
    && !(session.handoffPending && !session.hasMessages);
}

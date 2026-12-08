import { createHash, randomUUID } from 'node:crypto';
import type { CoreStore } from './core/store';
import { activeSession } from './session-continuation';

interface ConnectionSession { connectionId: string; sessionId: string }

export const CONNECTION_EPISODE_SESSION_PREFIX = 'session-skill-ep-';

export function connectionEpisodeSessionId(requestId: string): string {
  return `${CONNECTION_EPISODE_SESSION_PREFIX}${createHash('sha256').update(requestId).digest('hex').slice(0, 24)}`;
}

export function isConnectionEpisodeSession(sessionId: string | undefined): boolean {
  return typeof sessionId === 'string' && sessionId.startsWith(CONNECTION_EPISODE_SESSION_PREFIX);
}

/** Relation identity survives inputs, pauses and agreement changes; DSH owns the conversation. */
export async function connectionSession(core: Pick<CoreStore, 'readRecord' | 'getSession'>, connectionId: string): Promise<string> {
  const stored = await core.readRecord<ConnectionSession>('records', `skill-session:${connectionId}`);
  const id = stored?.value.sessionId ?? `session-skill-${createHash('sha256').update(connectionId).digest('hex')}`;
  return activeSession(core, id);
}

/** Called within the coordinator's admission lane, never while a native turn is outstanding. */
export async function resetConnectionSession(core: CoreStore, connectionId: string) {
  const key = `skill-session:${connectionId}`;
  const row = await core.readRecord<ConnectionSession>('records', key);
  const previousSessionId = await connectionSession(core, connectionId);
  const sessionId = `session-skill-${randomUUID()}`;
  await core.writeRecord('records', key, { connectionId, sessionId }, { expectedRevision: row?.revision ?? null });
  return { sessionId, previousSessionId };
}

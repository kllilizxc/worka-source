import type {SessionRef} from './core/types';

/** Origin is evidence about this input, never the caller's tool authority. */
export function shouldNotifyReply(session: SessionRef): boolean {
  // Connection replies are progress, not user attention (even after direct input).
  return !session.skillConnectionId && session.lastReplyOrigin === 'user';
}

/** Task providers supply facts only. The host owns all notification decisions. */
export interface SessionTaskProgress {
  id: string;
  sessionId: string;
  title: string;
  revision: string;
  status: 'running' | 'completed' | 'needs-input' | 'blocked' | 'failed';
  summary?: string;
  updatedAt?: number;
  read?: boolean;
  archived?: boolean;
}

/** A source-owned proposal for a user button; it carries no execution authority. */
export interface SessionTaskUnblock {
  sourceNoteId: string;
  itemId: string;
  sessionId: string;
  title: string;
  requestId: string;
  label: string;
  request: string;
  target: {noteId: string};
  updatedAt?: number;
}

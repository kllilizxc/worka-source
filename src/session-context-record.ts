import type { UserMessage } from '@deepseek-ai/dsh-llm';
import { isWakingStepMessage, workaMarker } from './message-source';

/** Native inject is durably represented by inbox insertion before user/message. */
export function sessionContextContent(events: readonly { type: string; data: unknown }[], marker: string): readonly unknown[] | undefined {
  for (const event of events) {
    const data = event.data;
    if (!data || typeof data !== 'object') continue;
    const messages = event.type === 'user/message' ? [data]
      : event.type === 'agent/inbox/spliced' && 'inserted' in data && Array.isArray(data.inserted) ? data.inserted : [];
    for (const message of messages) {
      if (message && typeof message === 'object' && 'source' in message && workaMarker(message.source) === marker
        && 'content' in message && Array.isArray(message.content)) return message.content;
    }
  }
  return undefined;
}

/** Move passive next-step context onto an initialized session surface while holding maintenance. */
export function settleIdleContext(agent: {
  inbox?: { nextStep?: readonly UserMessage[]; remove?: (id: UserMessage['id']) => boolean };
  session?: {
    snapshotEvents?: () => readonly { type?: unknown }[];
    append?: (type: 'user/message', message: UserMessage, options: { surfaceOp: 'append' }) => unknown;
  };
}): boolean {
  const nextStep = agent.inbox?.nextStep;
  if (!nextStep?.length || typeof agent.inbox?.remove !== 'function'
    || typeof agent.session?.snapshotEvents !== 'function' || typeof agent.session?.append !== 'function') return false;
  const passive = nextStep.filter(message => !isWakingStepMessage(message));
  if (!passive.length || !agent.session.snapshotEvents().some(event => event.type === 'system/message')) return false;
  let moved = false;
  for (const message of passive) {
    if (agent.inbox.remove(message.id)) {
      agent.session.append('user/message', message, { surfaceOp: 'append' });
      moved = true;
    }
  }
  return moved;
}

/** Persist context only. No prompt/inbox/run capability is accepted at this boundary. */
export async function recordSessionContext(port: {
  read(): Promise<string | undefined>;
  inject(): Promise<void> | void;
  flush(): Promise<boolean>;
}, content: string, matchContent = false): Promise<boolean> {
  const previous = await port.read();
  if (previous !== undefined && matchContent && previous !== content)
    throw new Error('Session record requestId was already used with different content');
  if (previous === undefined) await port.inject();
  // A prior injection may still need persistence after an earlier failed flush.
  if (!await port.flush()) throw new Error('Session context was not durably saved');
  return previous === undefined;
}

/** A host-authored Home notice is context, not an agent turn or a user request. */
export const HOME_ATTENTION_MESSAGE = 'home/attention-message';
/** Identity of a host notice already persisted in the native Home history. */
export type HomeMessageReference = { sessionId: string; messageId: string };
export async function publishHomeMessageReference(
  publish: ((sessionId: string, messageId: string, text: string) => Promise<{ messageId: string }>) | undefined,
  sessionId: string, messageId: string, text: string,
): Promise<HomeMessageReference | undefined> {
  if (!publish) return;
  try {
    const receipt = await publish(sessionId, messageId, text);
    return receipt.messageId ? { sessionId, messageId: receipt.messageId } : undefined;
  } catch { /* The actionable notification remains available without inventing a native row. */ }
}
/** The native driver has not created the conversation's system head yet. */
export class HomeConversationNotInitializedError extends Error {
  constructor() { super('Home conversation is not initialized; retry after its first native turn'); }
}
const PREFIX = 'Home previously told the user: ';
export const attentionMessageContext = (text:string) => PREFIX + text;
export function attentionMessageText(source:unknown, content:unknown):string|undefined {
  if (!source || typeof source!=='object' || !('kind' in source) || source.kind!=='worka'
      || !('marker' in source) || source.marker!==HOME_ATTENTION_MESSAGE || !Array.isArray(content)) return;
  const text=content.filter(part=>part && typeof part==='object' && part.type==='text' && typeof part.text==='string')
    .map(part=>part.text).join('');
  return text.startsWith(PREFIX) ? text.slice(PREFIX.length) : undefined;
}

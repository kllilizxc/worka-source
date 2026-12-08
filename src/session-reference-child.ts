import type { Session, UserMessage } from '@deepseek-ai/dsh-session';
import type { CoreStore } from './core/store';
import { extractInjectableSessionUris } from './session-reference-filter';

/** Register only a native-proven child lineage whose root already belongs to Worka. */
export async function discoverSessionReferenceChild(ports: {
  core: Pick<CoreStore, 'getSession'>;
  nativeSession(id: string): Session | undefined;
  discoverChild(parentId: string, childId: string, signal: AbortSignal): Promise<boolean>;
}, session: Session, messages: readonly UserMessage[], signal: AbortSignal): Promise<void> {
  if (!messages.some(message => message.source.kind === 'user' && 'rpcId' in message.source && message.source.rpcId &&
    message.content.some(part => part.type === 'text' && extractInjectableSessionUris(part.text).length > 0))) return;
  const missing: { id: string; parent: string }[] = [], seen = new Set<string>();
  let current: Session | undefined = session;
  for (;;) {
    signal.throwIfAborted();
    if (!current) return;
    const id = String(current.id);
    if (seen.has(id)) return;
    seen.add(id);
    const saved = (await ports.core.getSession(id))?.value;
    if (saved) {
      if (saved.purpose) return;
      break;
    }
    if (current.header.origin !== 'subagent' || !current.header.parentSession) return;
    const parent = String(current.header.parentSession);
    missing.push({ id, parent });
    if (missing.length > 64) return;
    current = ports.nativeSession(parent);
  }
  for (const { id, parent } of missing.reverse()) {
    signal.throwIfAborted();
    if (!await ports.discoverChild(parent, id, signal)) return;
  }
}

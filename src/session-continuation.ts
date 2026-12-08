import type { CoreStore } from './core/store';

/** Historical execution receipts retain their original id; new input follows this durable chain. */
export async function activeSession(core: Pick<CoreStore, 'getSession'>, id: string): Promise<string> {
  const visited = new Set<string>();
  while (!visited.has(id)) {
    visited.add(id);
    const next = (await core.getSession(id))?.value.continuedToSessionId;
    if (!next) return id;
    id = next;
  }
  throw new Error('会话接续关系异常');
}

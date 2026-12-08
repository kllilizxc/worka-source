import type { CoreStore } from './core/store';
import { activeHomeDesktop } from './home-settings';

/** Shared registered tool entry, including calls made from the native code tool. RPC defaults stay raw. */
export async function homeConversationToolInput(core: Pick<CoreStore, 'readRecord' | 'getSession'>, sessionId: string | undefined,
  method: string, input: Record<string, unknown>): Promise<Record<string, unknown>> {
  return method === 'session.get' && input.view === undefined && sessionId && await activeHomeDesktop(core, sessionId)
    ? { ...input, view: 'conversation' } : input;
}

import type { SessionController } from '@deepseek-ai/dsh-api-session-controller';
import type { SessionId } from '@deepseek-ai/dsh-session';

/** A finite host borrow of the canonical native Agent, including async admission. */
export interface NativeAgentUse extends Disposable {
  resolve(): ReturnType<SessionController['resolveAgent']>;
}

declare module '@deepseek-ai/dsh-api-session-controller' {
  interface SessionController {
    /** Worka's maintained host extension; absent in a stock controller. No Remote method. */
    holdAgent?(sessionId: SessionId): NativeAgentUse;
  }
}

export function holdNativeAgent(controller: SessionController, sessionId: SessionId): NativeAgentUse {
  return controller.holdAgent?.(sessionId) ?? {
    resolve: () => controller.resolveAgent(sessionId),
    [Symbol.dispose]() {},
  };
}

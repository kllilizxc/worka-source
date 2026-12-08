/** A peer message cannot answer or interrupt a user-owned interaction. */
export type SessionDeliveryBlock = { id: string; kind: 'approval' | 'question' | 'secret' };

export class SessionDeliveryBlockedError extends Error {
  readonly code = 'session/input-required';
  constructor(readonly sessionId: string, readonly interaction: SessionDeliveryBlock) {
    super('目标会话正在等待用户输入，请在原会话完成后继续。');
  }
  result() {
    return { accepted: false as const, sessionId: this.sessionId, blocked: this.interaction,
      message: this.message, href: `/~/session/${encodeURIComponent(this.sessionId)}` };
  }
}

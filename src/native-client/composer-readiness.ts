/** The native DOM owns view readiness; a live Session alone cannot prove it rendered. */
export type ObserveNativeComposer = (document: Document, changed: () => void) => {
  ready(sessionId: string): boolean;
  dispose(): void;
};

export const observeNativeComposer: ObserveNativeComposer = (document, changed) => {
  const observer = new MutationObserver(changed);
  observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-conversation-session'] });
  return {
    ready(sessionId) {
      const content = document.querySelector<HTMLElement>('[data-worka-embedded] [data-conversation-content]');
      if (content?.dataset.conversationSession !== sessionId) return false;
      // Approval/question takeovers are valid composers too. A failed factory's
      // empty seat is not; use the shared semantic regions, never private classes.
      return Boolean(content.querySelector('[data-conversation-region="composer"] :is([data-composer-card], [data-conversation-composer-overlay])'));
    },
    dispose() { observer.disconnect(); },
  };
};

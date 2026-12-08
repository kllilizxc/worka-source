/**
 * A routed/opened conversation may re-run its initialization effect when a
 * native session reconnects or the host switches window/embedded layout.
 * Explicit expand intent must never turn into a collapse on a later effect.
 */
export function openedConversationAction(input: {
  windowLayout: boolean;
  wideNote?: boolean;
  noteId?: string;
  expandRequestId?: string;
  sentExpandRequest?: string;
}): 'expand' | 'collapse' | undefined {
  if (input.windowLayout) return undefined; // Window layout is already expanded.
  if (input.wideNote) return 'expand';
  if (input.expandRequestId) {
    return input.sentExpandRequest === input.expandRequestId ? undefined : 'expand';
  }
  return input.noteId ? 'collapse' : undefined;
}

/** Exact settled Worka tool reply, clipped to its actual native scroll viewport. */
export function readReplyOrigin(document: Document | undefined, sessionId: string, callId: string, noteId?: string) {
  if (!document?.defaultView) return null;
  const view = document.defaultView;
  const session = [...document.querySelectorAll<HTMLElement>('[data-conversation-session]')]
    .find(node => node.dataset.conversationSession === sessionId && !node.closest('[data-worka-history-readonly]') && node.querySelector(':scope > [data-conversation-scroll]'));
  const scroller = session?.querySelector<HTMLElement>(':scope > [data-conversation-scroll]');
  const call = scroller && [...scroller.querySelectorAll<HTMLElement>('[data-chat-call-id]')]
    .find(node => node.dataset.chatCallId === callId);
  const settled = call && [...call.querySelectorAll<HTMLElement>('[data-tool="workbench"][data-state="ok"]')]
    .find(node => node.closest('[data-chat-call-id]') === call);
  const row = settled && call && [...call.querySelectorAll<HTMLElement>('[data-created-note-id]')]
    .find(node => node.closest('[data-chat-call-id]') === call && (!noteId || node.dataset.createdNoteId === noteId));
  if (!row || settled?.closest('[hidden]') || !scroller || !row.isConnected || row.closest('[hidden], [data-turn-process-hidden="true"]')) return null;
  for (let node: HTMLElement | null = row; node; node = node.parentElement) {
    const style = view.getComputedStyle(node);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return null;
  }
  const box = row.getBoundingClientRect(), port = scroller.getBoundingClientRect();
  const left = Math.max(0, box.left, port.left), top = Math.max(0, box.top, port.top);
  const right = Math.min(view.innerWidth, box.right, port.right), bottom = Math.min(view.innerHeight, box.bottom, port.bottom);
  if (right <= left || bottom <= top) return null;
  return { left, top, width: right - left, height: bottom - top };
}

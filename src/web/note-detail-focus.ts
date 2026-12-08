function available(target: HTMLElement | null): target is HTMLElement {
  if (!target?.isConnected || target.closest('[hidden], [inert], dialog:not([open])')) return false;
  const style = target.ownerDocument.defaultView?.getComputedStyle(target);
  return style?.display !== 'none' && style?.visibility !== 'hidden';
}

/** Non-modal notes share the host focus root with the native composer. */
export function showNoteDetail(dialog: HTMLDialogElement) {
  const doc = dialog.ownerDocument;
  const previous = doc.activeElement instanceof HTMLElement ? doc.activeElement : null;
  // The native composer forwards unclaimed Escape. Other frames (including
  // compact notes) may own a keyboard context that cannot return this detail.
  const keepInput = Boolean(previous && !previous.closest('.note-detail-layer')
    && previous.matches('input:not([readonly]):not([disabled]), textarea:not([readonly]):not([disabled]), [contenteditable="true"], iframe.native-conversation-frame')
    && available(previous));
  dialog.show();
  const coarsePointer = doc.defaultView?.matchMedia?.('(pointer: coarse)').matches === true;
  if (keepInput && previous) previous.focus({ preventScroll: true });
  else if (coarsePointer) { dialog.tabIndex = -1; dialog.focus({ preventScroll: true }); }
  else dialog.querySelector<HTMLElement>('[data-note-return]')?.focus({ preventScroll: true });
  return previous;
}

/** Management is an explicit navigation target, including when Safari leaves
 * mouse-activated buttons unfocused and a separate iframe still owns input. */
export function focusNoteManagement(dialog: HTMLDialogElement) {
  dialog.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus({ preventScroll: true });
}

/** Wait for the new surface to mount; never steal focus back from its controls. */
export function restoreNoteDetailFocus(dialog: HTMLDialogElement, previous: HTMLElement | null) {
  const doc = dialog.ownerDocument;
  queueMicrotask(() => {
    if (dialog.open || !previous || previous === doc.body || previous === doc.documentElement) return;
    if (previous.matches('iframe.native-conversation-frame')) return;
    const active = doc.activeElement;
    if (active && active !== doc.body && active !== doc.documentElement && !dialog.contains(active)) return;
    if (!available(previous)) return;
    previous.focus({ preventScroll: true });
  });
}

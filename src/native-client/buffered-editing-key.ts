import type { BufferedNavigationAction } from './buffered-navigation';

function characterOffset(text: string, offset: number, backward: boolean) {
  const segments = new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(text);
  const points = [...segments].map(segment => segment.index); points.push(text.length);
  return backward ? [...points].reverse().find(point => point < offset) ?? 0 : points.find(point => point > offset) ?? text.length;
}

/** Browser default editing does not run for a synthetic keydown. Replay the
 * standard supported selection/deletion operations explicitly; leave uncommon
 * platform shortcuts pending rather than claiming they succeeded. */
export function performBufferedEditingKey(doc: Document, target: HTMLElement, action: Extract<BufferedNavigationAction, { kind: 'key' }>) {
  const command = action.meta || action.ctrl;
  const textControl = target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' ? target as HTMLInputElement | HTMLTextAreaElement : undefined;
  if (!command && !action.alt && (action.key === ' ' || action.key === 'Enter')) {
    if (action.key === 'Enter' && textControl?.tagName === 'INPUT') {
      textControl.form?.requestSubmit(); return true;
    }
    return doc.execCommand('insertText', false, action.key === 'Enter' ? '\n' : ' ');
  }
  if (command && !action.alt && action.key.toLowerCase() === 'a') {
    if (textControl) { textControl.select(); return true; }
    const selection = doc.getSelection(); if (!selection) return false;
    selection.selectAllChildren(target); return true;
  }
  if (action.key === 'Backspace' || action.key === 'Delete') {
    // Platform-specific word and line deletion must not degrade to deleting a
    // single character. Keep the action pending if we cannot reproduce it.
    if (command || action.alt) return false;
    return doc.execCommand(action.key === 'Backspace' ? 'delete' : 'forwardDelete');
  }
  const directions: Record<string, 'backward' | 'forward'> = { ArrowLeft: 'backward', ArrowRight: 'forward', ArrowUp: 'backward', ArrowDown: 'forward', Home: 'backward', End: 'forward' };
  const direction = directions[action.key];
  if (!direction || action.alt) return false;
  if (textControl) {
    if (command || action.key === 'ArrowUp' || action.key === 'ArrowDown') return false;
    const start = textControl.selectionStart, end = textControl.selectionEnd;
    if (start === null || end === null) return false;
    const backward = direction === 'backward', anchor = textControl.selectionDirection === 'backward' ? end : start;
    const focus = textControl.selectionDirection === 'backward' ? start : end;
    const text = textControl.value, line = action.shift ? focus : backward ? start : end;
    const next = action.key === 'Home' ? (line === 0 ? 0 : text.lastIndexOf('\n', line - 1) + 1)
      : action.key === 'End' ? (text.indexOf('\n', line) < 0 ? text.length : text.indexOf('\n', line))
      : !action.shift && start !== end ? (backward ? start : end)
      : characterOffset(text, action.shift ? focus : backward ? start : end, backward);
    if (!action.shift) textControl.setSelectionRange(next, next);
    else textControl.setSelectionRange(Math.min(anchor, next), Math.max(anchor, next), next < anchor ? 'backward' : 'forward');
    return true;
  }
  const selection = doc.getSelection();
  if (!selection || typeof selection.modify !== 'function') return false;
  const granularity = action.key === 'Home' || action.key === 'End' ? 'lineboundary'
    : action.key === 'ArrowUp' || action.key === 'ArrowDown' ? 'line' : command ? 'word' : 'character';
  selection.modify(action.shift ? 'extend' : 'move', direction, granularity);
  return true;
}

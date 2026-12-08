import { performBufferedEditingKey } from './buffered-editing-key';

export type BufferedNavigationAction = { kind: 'tab'; direction: 1 | -1 }
  | { kind: 'submit'; ctrl: boolean; meta: boolean } | { kind: 'text'; text: string } | { kind: 'type'; text: string }
  | { kind: 'key'; key: string; code: string; ctrl: boolean; meta: boolean; alt: boolean; shift: boolean };

type BufferedKey = Extract<BufferedNavigationAction, { kind: 'key' }>;

/** Synthetic key events do not perform browser defaults. Only accept the
 * native choice-control defaults that can be reproduced without a gesture. */
export function canReplayNativeChoiceKey(target: HTMLElement, action: BufferedKey) {
  if (target.tagName === 'SELECT') {
    const select = target as HTMLSelectElement;
    return !select.disabled && !select.multiple && !action.ctrl && !action.meta && !action.alt && !action.shift
      && ['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(action.key);
  }
  if (target.tagName !== 'INPUT' || !['checkbox', 'radio'].includes((target as HTMLInputElement).type)) return undefined;
  return !(target as HTMLInputElement).disabled && action.key === ' ' && !action.ctrl && !action.meta && !action.alt && !action.shift;
}

/** Reproduce the value and bubbling events of an unmodified native choice
 * key. Unsupported defaults remain pending for recovery instead of silently
 * losing the user's input. */
export function replayNativeChoiceKey(target: HTMLElement, action: BufferedKey) {
  if (!canReplayNativeChoiceKey(target, action)) return false;
  if (target.tagName === 'INPUT') { target.click(); return true; }
  const select = target as HTMLSelectElement, options = [...select.options];
  const eligible = (option: HTMLOptionElement) => !option.disabled
    && !(option.parentElement?.tagName === 'OPTGROUP' && (option.parentElement as HTMLOptGroupElement).disabled);
  const direction = action.key === 'ArrowUp' || action.key === 'End' ? -1 : 1;
  let index = action.key === 'Home' ? 0 : action.key === 'End' ? options.length - 1 : select.selectedIndex + direction;
  if (select.selectedIndex < 0 && action.key === 'ArrowUp') index = options.length - 1;
  while (index >= 0 && index < options.length && !eligible(options[index]!)) index += direction;
  if (index < 0 || index >= options.length || index === select.selectedIndex) return true;
  select.selectedIndex = index;
  const EventClass = select.ownerDocument.defaultView!.Event;
  select.dispatchEvent(new EventClass('input', { bubbles: true }));
  select.dispatchEvent(new EventClass('change', { bubbles: true }));
  return true;
}

/** Dispatch the replayed key to the actual focused control, then supply only
 * browser defaults that synthetic events cannot perform. */
export function performBufferedKey(target: HTMLElement, action: BufferedKey) {
  const choice = canReplayNativeChoiceKey(target, action);
  // Avoid dispatching unsupported choice keys repeatedly on retry.
  if (choice === false) return false;
  const KeyEvent = target.ownerDocument.defaultView?.KeyboardEvent ?? KeyboardEvent;
  const options = { key: action.key, code: action.code, ctrlKey: action.ctrl, metaKey: action.meta, altKey: action.alt, shiftKey: action.shift, bubbles: true };
  const keydown = new KeyEvent('keydown', { ...options, cancelable: true });
  target.dispatchEvent(keydown);
  target.dispatchEvent(new KeyEvent('keyup', options));
  const editable = target.isContentEditable || target.tagName === 'TEXTAREA' || target.tagName === 'INPUT'
    && !['button', 'checkbox', 'radio', 'submit', 'reset', 'file'].includes((target as HTMLInputElement).type);
  if (editable && !keydown.defaultPrevented) return performBufferedEditingKey(target.ownerDocument, target, action);
  if (choice && !keydown.defaultPrevented) return replayNativeChoiceKey(target, action);
  if (!editable && !keydown.defaultPrevented && !action.ctrl && !action.meta && !action.alt
    && (action.key === 'Enter' || action.key === ' ') && target.matches('button, a[href], input[type="button"], input[type="submit"], [role="button"]')) target.click();
  return true;
}

/** Follow focus across the same-origin iframe boundary after a replayed Tab. */
export function bufferedActiveElement(doc: Document): HTMLElement | null {
  try {
    const frame = doc.defaultView?.frameElement;
    const parent = frame?.ownerDocument;
    if (frame && parent && parent.activeElement !== frame) return parent.activeElement as HTMLElement | null;
  } catch { /* A cross-origin parent cannot be traversed. */ }
  return doc.activeElement as HTMLElement | null;
}

/** Restoring the composer is safe only while the host's owner-bound buffer
 * still has focus and the last acknowledged destination was that composer. */
export function isOwnedSwitchBuffer(active: HTMLElement | null, owner: string) {
  return active?.dataset.workaSwitchBuffer === 'true' && active.dataset.workaSwitchOwner === owner;
}

export function mayStartBufferedFocus(active: HTMLElement | null, editor: HTMLElement | null, owner: string) {
  return Boolean(editor && active === editor) || isOwnedSwitchBuffer(active, owner);
}

export function mayRestoreBufferedFocus(active: HTMLElement | null, previous: HTMLElement | undefined, requested: boolean, owner: string) {
  return requested && isOwnedSwitchBuffer(active, owner)
    && Boolean(previous?.matches('[data-composer-input], [data-conversation-region="composer"] [contenteditable="true"]'));
}

function focusStops(doc: Document, visible: (element: HTMLElement) => boolean) {
  return [...doc.querySelectorAll<HTMLElement>('button, a[href], input, textarea, select, iframe, [contenteditable="true"], [tabindex]')]
    .filter(element => (element.tabIndex >= 0 || element.isContentEditable && !element.hasAttribute('tabindex'))
      && !element.matches(':disabled') && !element.closest('[inert], [hidden]') && visible(element));
}

export function performBufferedNavigation(doc: Document, action: BufferedNavigationAction, visible = (element: HTMLElement) => element.getClientRects().length > 0) {
  if (action.kind !== 'tab') return false;
  const active = bufferedActiveElement(doc);
  if (!active) return false;
  let currentDoc = active.ownerDocument, current: Element = active;
  while (currentDoc) {
    const controls = focusStops(currentDoc, visible), index = controls.indexOf(current as HTMLElement);
    const next = index >= 0 ? controls[index + action.direction] : undefined;
    if (next) {
      next.focus();
      if (next.ownerDocument.activeElement !== next) return false;
      if (next.tagName === 'IFRAME') {
        try {
          const inner = (next as HTMLIFrameElement).contentDocument;
          const nested = inner && focusStops(inner, visible);
          const entry = action.direction === 1 ? nested?.[0] : nested?.at(-1);
          entry?.focus();
        } catch { /* The browser keeps focus on a cross-origin frame. */ }
      }
      return true;
    }
    try {
      const frame = currentDoc.defaultView?.frameElement;
      if (!frame) return false;
      current = frame; currentDoc = frame.ownerDocument;
    } catch { return false; }
  }
  return false;
}

/** A resumed request continues at the first unacknowledged action. Duplicate
 * deliveries supersede their older scheduled callbacks. */
export class BufferedNavigation {
  private progress = new Map<string, number>();
  private generation = new Map<string, number>();
  constructor(private readonly schedule: (task: () => void) => void) {}
  release(owner: string) { this.progress.delete(owner); this.generation.delete(owner); }

  run(owner: string, actions: readonly BufferedNavigationAction[], acknowledged: number,
    allowed: () => boolean, perform: (action: BufferedNavigationAction) => boolean, report: (completed: number) => void) {
    const generation = (this.generation.get(owner) ?? 0) + 1; this.generation.set(owner, generation);
    let completed = Math.max(this.progress.get(owner) ?? 0, acknowledged);
    const next = () => this.schedule(() => {
      if (this.generation.get(owner) !== generation || !allowed()) return;
      if (completed >= actions.length) { report(completed); return; }
      if (!perform(actions[completed])) return;
      this.progress.set(owner, ++completed); report(completed);
      if (completed < actions.length) next();
    });
    next();
  }
}

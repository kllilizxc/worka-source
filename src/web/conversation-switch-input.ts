import type { BufferedNavigationAction } from '../native-client/buffered-navigation';
import { ui } from './ui-copy';
import { NOTE_TAG_LAUNCH_MAX_AGE } from './note-surface-motion';

/** A real editing control holds input while the outgoing native document exits.
 * Buffers are keyed by requested identity so a superseded destination never
 * receives the next destination's text (and vice versa). */
export class ConversationSwitchInput {
  private buffers = new Map<string, string>();
  private files = new Map<string, Array<{ id: string; file: File }>>();
  private ranges = new Map<string, { start: number; end: number }>();
  private beforeTab = new Map<string, { text: string; start: number; end: number }>();
  private navigation = new Map<string, BufferedNavigationAction[]>();
  private afterTab = new Set<string>();
  private completedNavigation = new Map<string, number>();
  private deferredFiles = new Map<string, Array<{ id: string; file: File }>>();
  private input?: HTMLTextAreaElement;
  private owner?: string;
  private composing = false;
  private afterComposition?: { owner: string; frame: HTMLIFrameElement | null; deferFocus?: boolean; gestureOwner?: string };
  private compositionDeadline?: ReturnType<typeof setTimeout>;
  private selection = 0;
  private ready?: () => void;
  private requests = new Map<string, string>();
  private listeners = new Set<() => void>();
  private transferHolds = new Set<object>();
  private deferredListeners = new Set<(owner: string, files: File[]) => void>();
  private pointerIntent?: { frame: HTMLIFrameElement | null; at: number; timeline: number; control: Element; pointerId: number; x: number; y: number; moved: boolean; sessionId?: string };
  private gesture?: { owner: string; at: number; timeline: number };
  private bubbleOwner?: (sessionId: string) => string | undefined;
  private anticipated?: { owner: string; timer: ReturnType<typeof setTimeout>; focus: HTMLElement | null };
  private armedControl?: Element;
  private pasteControl?: Element;
  private waitingInput = false;
  private started = false;

  constructor(private readonly document: Document) {}
  setBubbleOwnerResolver(resolve?: (sessionId: string) => string | undefined) { this.bubbleOwner = resolve; }
  get active() { return Boolean(this.owner && this.input && this.started); }
  get transferReady() { return this.transferHolds.size === 0; }
  isCurrent(owner: string) { return this.owner === owner && Boolean(this.input); }
  gestureTime(owner: string) {
    const gesture = this.gesture, age = gesture && performance.now() - gesture.at;
    return gesture?.owner === owner && age !== undefined && age >= 0 && age <= NOTE_TAG_LAUNCH_MAX_AGE ? gesture.at : undefined;
  }
  gestureTimeline(owner: string) { return this.gestureTime(owner) === undefined ? undefined : this.gesture?.timeline; }
  rememberGesture(owner: string, frame: HTMLIFrameElement | null) {
    const pointer = this.pointerIntent, age = pointer && performance.now() - pointer.at;
    this.gesture = owner && pointer && pointer.frame === frame && age !== undefined && age >= 0 && age <= NOTE_TAG_LAUNCH_MAX_AGE
      ? { owner, at: pointer.at, timeline: pointer.timeline } : undefined;
  }

  /** Arm a direct identity change only after navigation accepts it. The
   * buffer receives focus without starting the native handoff, so merely
   * selecting a conversation does not expand its composer. */
  commitDirect(current: string, next: string, frame: HTMLIFrameElement | null, commit: () => boolean | void, gestureOwner = next) {
    if (commit() === false) { this.endAnticipation(next, true); return false; }
    const pointer = this.pointerIntent, age = pointer && performance.now() - pointer.at;
    const directed = pointer && pointer.frame === frame && age !== undefined && age >= 0 && age < 1500;
    const focusedControl = this.document.activeElement?.closest('.conversation-bubble-open, .conversation-switcher-item, .note-card');
    // A restored/programmatic initial conversation must not steal unrelated
    // focus. An actual bubble gesture, including a first open with no iframe,
    // can immediately receive the user's next keystroke.
    if (next && current !== next && (current || directed || focusedControl)) this.select(next, frame, true, gestureOwner);
    else this.endAnticipation(next, false);
    return true;
  }

  private endAnticipation(owner?: string, restore = false) {
    const pending = this.anticipated;
    if (!pending || (owner && pending.owner !== owner)) return;
    this.anticipated = undefined; clearTimeout(pending.timer);
    if (restore && this.owner === pending.owner) {
      const focused = this.document.activeElement === this.input;
      // The rejected destination retains its buffered draft and actions for
      // a later retry, but must not keep a hidden editor focused while the
      // previous conversation remains selected.
      this.park();
      if (focused && pending.focus?.isConnected) pending.focus.focus({ preventScroll: true });
    }
  }

  /** Keep the destination's native focus handoff behind the outgoing input
   * guard, even if its iframe binds before the old picture has exited. */
  holdTransfer() {
    const hold = {};
    this.transferHolds.add(hold);
    return () => {
      if (!this.transferHolds.delete(hold) || this.transferHolds.size) return;
      for (const listener of this.listeners) listener();
    };
  }

  /** A click on the outgoing picture must not leave focus in that document.
   * Keep subsequent typing with the already selected destination. */
  focusAfterIgnoredClick() {
    if (!this.owner || !this.input) return;
    // Focusing the buffer is only preparation. An ignored click must not
    // trigger a native focus handoff (and expand B) without actual input.
    this.armedControl = undefined;
    this.input.focus({ preventScroll: true });
  }

  /** Pointerdown precedes the browser moving focus to a clicked card/button. */
  watchPointer(frame: () => HTMLIFrameElement | null, canvas: Element) {
    const pointerdown = (event: PointerEvent) => {
      const target = event.target as Element | null;
      if (!target?.closest?.('.note-card, .conversation-bubble-open, .conversation-switcher-item')) {
        this.pointerIntent = undefined;
        return;
      }
      const current = frame();
      this.pointerIntent = { frame: current, at: performance.now(), timeline: Number(this.document.timeline?.currentTime ?? performance.now()), control: target.closest('button') ?? target, pointerId: event.pointerId,
        x: event.clientX, y: event.clientY, moved: false, sessionId: target.closest<HTMLElement>('.conversation-bubble')?.dataset.sessionId };
    };
    const pointermove = (event: PointerEvent) => {
      const intent = this.pointerIntent;
      if (intent?.pointerId === event.pointerId && Math.hypot(event.clientX - intent.x, event.clientY - intent.y) > 4) intent.moved = true;
    };
    const pointerup = (event: PointerEvent) => {
      const intent = this.pointerIntent;
      if (intent?.pointerId !== event.pointerId) return;
      intent.at = performance.now(); intent.timeline = Number(this.document.timeline?.currentTime ?? intent.at);
      if (intent.moved || Math.hypot(event.clientX - intent.x, event.clientY - intent.y) > 4 || !intent.sessionId || !intent.control.closest('.conversation-bubble-open')) return;
      const owner = this.bubbleOwner?.(intent.sessionId);
      if (!owner) return;
      this.endAnticipation(undefined, true);
      const focus = this.document.activeElement as HTMLElement | null;
      this.select(owner, intent.frame, true);
      // The worker still decides whether the pointer was a tap. Preserve its
      // gesture clock until the accepted selection names the same owner.
      this.pointerIntent = intent;
      const timer = setTimeout(() => {
        // A busy worker can still accept the tap. Keep actual input with B
        // until acceptance or rejection; a deadline only releases an empty
        // provisional focus.
        if (this.anticipated?.owner === owner && this.owner === owner && this.active) return;
        this.endAnticipation(owner, true);
      }, 1500);
      this.anticipated = { owner, timer, focus };
    };
    const pointercancel = (event: PointerEvent) => { if (this.pointerIntent?.pointerId === event.pointerId) this.pointerIntent = undefined; };
    const keydown = (event: KeyboardEvent) => {
      const target = event.target as Node | null, control = this.armedControl;
      if (!control || !target || !(control === target || control.contains(target)) || !this.input || !this.owner) return;
      const paste = (event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 'v';
      const printable = !event.ctrlKey && !event.metaKey && !event.altKey && Array.from(event.key).length === 1;
      const navigation = event.key === 'Tab' || event.key === 'Enter';
      if (!paste && !printable && !navigation && !event.isComposing && event.key !== 'Process' && event.key !== 'Dead') return;
      this.started = true; this.armedControl = undefined;
      let dispatched = false;
      if (paste) { this.pasteControl = control; this.waitingInput = true; }
      else if (event.isComposing || event.key === 'Process' || event.key === 'Dead') this.waitingInput = true;
      this.input.focus({ preventScroll: true });
      if (event.key === 'Enter' && event.shiftKey) {
        event.preventDefault(); this.input.setRangeText('\n', this.input.selectionStart, this.input.selectionEnd, 'end');
        this.buffers.set(this.owner, this.input.value);
      } else if (navigation) {
        event.preventDefault();
        const KeyEvent = this.document.defaultView?.KeyboardEvent;
        if (KeyEvent) {
          dispatched = true;
          this.input.dispatchEvent(new KeyEvent('keydown', { key: event.key, code: event.code, shiftKey: event.shiftKey,
            ctrlKey: event.ctrlKey, metaKey: event.metaKey, altKey: event.altKey, bubbles: true, cancelable: true }));
        }
      } else if (printable) {
        event.preventDefault();
        this.input.setRangeText(event.key, this.input.selectionStart, this.input.selectionEnd, 'end');
        this.buffers.set(this.owner, this.input.value);
      }
      if (!this.waitingInput && !dispatched) for (const listener of this.listeners) listener();
    };
    const click = (event: MouseEvent) => {
      const intent = this.pointerIntent, target = event.target as Node | null;
      if (intent && target && (intent.control === target || intent.control.contains(target))) { intent.at = performance.now(); intent.timeline = Number(this.document.timeline?.currentTime ?? intent.at); }
    };
    const paste = (event: ClipboardEvent) => {
      const target = event.target as Node | null, control = this.pasteControl;
      if (!control || !target || !(control === target || control.contains(target))) return;
      this.capturePaste(event, true);
    };
    canvas.addEventListener('pointerdown', pointerdown as EventListener, true);
    canvas.addEventListener('pointermove', pointermove as EventListener, true);
    canvas.addEventListener('pointerup', pointerup as EventListener, true);
    canvas.addEventListener('pointercancel', pointercancel as EventListener, true);
    canvas.addEventListener('click', click as EventListener, true);
    canvas.addEventListener('keydown', keydown as EventListener, true);
    canvas.addEventListener('paste', paste as EventListener, true);
    return () => { canvas.removeEventListener('pointerdown', pointerdown as EventListener, true); canvas.removeEventListener('pointermove', pointermove as EventListener, true); canvas.removeEventListener('pointerup', pointerup as EventListener, true); canvas.removeEventListener('pointercancel', pointercancel as EventListener, true); canvas.removeEventListener('click', click as EventListener, true); canvas.removeEventListener('keydown', keydown as EventListener, true); canvas.removeEventListener('paste', paste as EventListener, true); this.endAnticipation(undefined, true); this.pointerIntent = undefined; this.armedControl = undefined; this.pasteControl = undefined; };
  }

  private announceInput() {
    const wasStarted = this.started;
    this.started = true; this.armedControl = undefined;
    if (!this.waitingInput && wasStarted) return;
    this.waitingInput = false; this.pasteControl = undefined;
    for (const listener of this.listeners) listener();
  }

  private capturePaste(event: ClipboardEvent, fromControl = false) {
    const input = this.input, owner = this.owner, clipboard = event.clipboardData;
    if (!input || !owner || !clipboard) return;
    const afterTab = this.afterTab.has(owner);
    if (afterTab && !clipboard.files.length) {
      event.preventDefault(); const text = clipboard.getData('text/plain');
      if (text) { const actions = this.navigation.get(owner) ?? []; actions.push({ kind: 'type', text }); this.navigation.set(owner, actions); }
      this.announceInput(); return;
    }
    if (!clipboard.files.length && !fromControl) return; // textarea handles text paste natively
    event.preventDefault();
    if (clipboard.files.length) {
      const target = this.beforeTab.has(owner) ? this.deferredFiles : this.files;
      const files = target.get(owner) ?? [];
      for (const file of Array.from(clipboard.files)) files.push({ id: crypto.randomUUID(), file });
      target.set(owner, files);
      if (target === this.deferredFiles) {
        const pending = files.map(item => item.file);
        for (const listener of this.deferredListeners) listener(owner, pending);
      }
    }
    const text = clipboard.getData('text/plain');
    if (afterTab && text) { const actions = this.navigation.get(owner) ?? []; actions.push({ kind: 'type', text }); this.navigation.set(owner, actions); }
    else if (text) { input.setRangeText(text, input.selectionStart, input.selectionEnd, 'end'); this.buffers.set(owner, input.value); }
    this.announceInput();
  }

  select(owner: string, frame: HTMLIFrameElement | null, deferFocus = false, gestureOwner = owner) {
    this.selection++;
    if (this.anticipated?.owner === owner) this.endAnticipation(owner);
    if (this.composing && owner === this.owner) return;
    if (this.composing && owner !== this.owner) { this.afterComposition = { owner, frame, deferFocus, gestureOwner }; return; }
    if (!owner) { this.park(); return; }
    const pointer = this.pointerIntent;
    const directed = Boolean(pointer && pointer.frame === frame && performance.now() - pointer.at < 1500);
    this.pointerIntent = undefined;
    this.gesture = directed ? { owner: gestureOwner, at: pointer!.at, timeline: pointer!.timeline } : undefined;
    if (!this.input) {
      this.started = !directed && !deferFocus;
      const input = this.input = this.document.createElement('textarea');
      input.setAttribute('aria-label', ui('切换中的对话输入'));
      input.dataset.workaSwitchBuffer = 'true';
      input.tabIndex = -1;
      Object.assign(input.style, { position: 'fixed', width: '1px', height: '1px', opacity: '0', left: '0', bottom: '0', zIndex: '-1' });
      input.addEventListener('input', () => {
        if (this.input !== input || !this.owner) return;
        if (this.afterTab.has(this.owner) && !this.composing && input.value) {
          const actions = this.navigation.get(this.owner) ?? []; actions.push({ kind: 'type', text: input.value }); this.navigation.set(this.owner, actions);
          input.value = '';
        }
        this.buffers.set(this.owner, input.value); this.announceInput();
      });
      input.addEventListener('paste', event => { if (this.input === input) this.capturePaste(event); });
      input.addEventListener('compositionstart', () => { if (this.input === input) { this.composing = true; this.announceInput(); } });
      input.addEventListener('compositionend', () => {
        if (this.input !== input) return;
        clearTimeout(this.compositionDeadline); this.compositionDeadline = undefined;
        this.composing = false;
        const owner = this.owner;
        const next = this.afterComposition; this.afterComposition = undefined;
        // The final composition input can follow compositionend in the same
        // event turn. Let it reach its original owner before changing buffers.
        const selection = this.selection;
        queueMicrotask(() => {
          if (this.input !== input) return;
          if (owner && this.afterTab.has(owner) && input.value) {
            const actions = this.navigation.get(owner) ?? []; actions.push({ kind: 'type', text: input.value }); this.navigation.set(owner, actions);
            input.value = ''; this.buffers.set(owner, '');
          }
          if (next) { if (this.selection === selection) this.select(next.owner, next.frame, next.deferFocus, next.gestureOwner); }
          else this.ready?.();
        });
      });
      input.addEventListener('keydown', event => {
        if (this.input !== input) return;
        if (event.repeat && !event.isComposing && !this.composing && (event.key === 'Enter' && !event.shiftKey || this.owner && this.afterTab.has(this.owner) && event.key === ' ')) { event.preventDefault(); return; }
        if (this.owner && event.key === 'Enter' && !event.shiftKey && !event.altKey && !event.isComposing && !this.composing && !this.afterTab.has(this.owner)) {
          event.preventDefault();
          if (!this.beforeTab.has(this.owner)) this.beforeTab.set(this.owner, { text: input.value, start: input.selectionStart, end: input.selectionEnd });
          else if (input.value) { const actions = this.navigation.get(this.owner) ?? []; actions.push({ kind: 'text', text: input.value }); this.navigation.set(this.owner, actions); }
          input.value = ''; this.buffers.set(this.owner, '');
          const actions = this.navigation.get(this.owner) ?? []; actions.push({ kind: 'submit', ctrl: event.ctrlKey, meta: event.metaKey }); this.navigation.set(this.owner, actions);
          this.started = true; for (const listener of this.listeners) listener();
          return;
        }
        if (event.key === 'Tab') {
          event.preventDefault();
          if (this.owner && !this.beforeTab.has(this.owner)) {
            this.beforeTab.set(this.owner, { text: input.value, start: input.selectionStart, end: input.selectionEnd });
            input.value = ''; this.buffers.set(this.owner, '');
          } else if (this.owner && !this.afterTab.has(this.owner) && input.value) {
            const actions = this.navigation.get(this.owner) ?? []; actions.push({ kind: 'text', text: input.value }); this.navigation.set(this.owner, actions);
            input.value = ''; this.buffers.set(this.owner, '');
          }
          if (this.owner) this.afterTab.add(this.owner);
          if (this.owner) { const actions = this.navigation.get(this.owner) ?? []; actions.push({ kind: 'tab', direction: event.shiftKey ? -1 : 1 }); this.navigation.set(this.owner, actions); }
          this.started = true; for (const listener of this.listeners) listener();
        } else if (this.owner && this.afterTab.has(this.owner)) {
          if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 'v') return;
          if (!event.isComposing && !this.composing && (event.key === 'Enter' || event.key === ' ')) {
            event.preventDefault(); const actions = this.navigation.get(this.owner) ?? [];
            actions.push({ kind: 'key', key: event.key, code: event.code, ctrl: event.ctrlKey, meta: event.metaKey, alt: event.altKey, shift: event.shiftKey }); this.navigation.set(this.owner, actions);
          } else if (!event.isComposing && !this.composing && !event.metaKey && !event.ctrlKey && !event.altKey && Array.from(event.key).length === 1) {
            event.preventDefault(); const actions = this.navigation.get(this.owner) ?? []; actions.push({ kind: 'type', text: event.key }); this.navigation.set(this.owner, actions);
          } else if (!event.isComposing && !this.composing && !['Shift', 'Control', 'Alt', 'Meta'].includes(event.key)) {
            event.preventDefault(); const actions = this.navigation.get(this.owner) ?? [];
            actions.push({ kind: 'key', key: event.key, code: event.code, ctrl: event.ctrlKey, meta: event.metaKey, alt: event.altKey, shift: event.shiftKey });
            this.navigation.set(this.owner, actions);
          }
          if (event.defaultPrevented) { this.started = true; for (const listener of this.listeners) listener(); }
        }
      });
      this.document.body.append(input);
    }
    if (this.owner) {
      this.buffers.set(this.owner, this.input.value);
      this.ranges.set(this.owner, { start: this.input.selectionStart, end: this.input.selectionEnd });
    }
    this.owner = owner;
    this.input.dataset.workaSwitchOwner = owner;
    this.input.value = this.buffers.get(owner) ?? '';
    const range = this.ranges.get(owner);
    if (range) this.input.setSelectionRange(range.start, range.end);
    if (directed) {
      this.started = Boolean(this.input.value || this.files.get(owner)?.length || this.beforeTab.has(owner));
      this.armedControl = deferFocus ? undefined : pointer!.control;
      // A direct replacement may unmount its clicked bubble. Focus the
      // destination buffer now, but do not start its native handoff until
      // an actual edit arrives.
      if (deferFocus) this.input.focus({ preventScroll: true });
    }
    else if (deferFocus) {
      this.started = Boolean(this.input.value || this.files.get(owner)?.length || this.beforeTab.has(owner));
      this.input.focus({ preventScroll: true });
    } else if (this.started) this.input.focus({ preventScroll: true });
    for (const listener of this.listeners) listener();
  }

  watch(listener: () => void) { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  watchDeferred(listener: (owner: string, files: File[]) => void) { this.deferredListeners.add(listener); return () => { this.deferredListeners.delete(listener); }; }

  /** Caller waits for composition to finish before transferring a snapshot. */
  snapshot(owner: string, ready: () => void) {
    if (this.owner !== owner || !this.input) return undefined;
    if (this.composing) { this.ready = ready; return undefined; }
    this.ready = undefined;
    let requestId = this.requests.get(owner);
    if (!requestId) { requestId = crypto.randomUUID(); this.requests.set(owner, requestId); }
    const before = this.beforeTab.get(owner);
    const actions = [...(this.navigation.get(owner) ?? [])];
    if (before && !this.afterTab.has(owner) && this.input.value) actions.push({ kind: 'text', text: this.input.value });
    return { requestId, text: before?.text ?? this.input.value, files: (this.files.get(owner) ?? []).slice(0, 30), start: before?.start ?? this.input.selectionStart, end: before?.end ?? this.input.selectionEnd, actions, completed: this.completedNavigation.get(owner) ?? 0, focused: this.document.activeElement === this.input };
  }

  deferred(owner: string) {
    if (!this.beforeTab.has(owner)) return undefined;
    const text = this.afterTab.has(owner) ? (this.owner === owner && this.input ? this.input.value : this.buffers.get(owner) ?? '') : '';
    const files = this.deferredFiles.get(owner) ?? [];
    return text || files.length ? { text, files: files.map(item => item.file) } : undefined;
  }

  clearDeferredText(owner: string, text: string) {
    if (this.owner === owner && this.input && this.input.value === text) { this.input.value = ''; this.buffers.set(owner, ''); }
  }

  clearDeferredFiles(owner: string, files: readonly File[]) {
    const sent = new Set(files);
    const remaining = (this.deferredFiles.get(owner) ?? []).filter(item => !sent.has(item.file));
    if (remaining.length) this.deferredFiles.set(owner, remaining); else this.deferredFiles.delete(owner);
  }

  pendingFiles(owner: string) { return (this.files.get(owner) ?? []).map(item => item.file); }
  acknowledgeFiles(owner: string, ids: readonly string[]) {
    const accepted = new Set(ids), remaining = (this.files.get(owner) ?? []).filter(item => !accepted.has(item.id));
    if (remaining.length) this.files.set(owner, remaining); else this.files.delete(owner);
  }
  clearPendingFiles(owner: string, files: readonly File[]) {
    const sent = new Set(files);
    const remaining = (this.files.get(owner) ?? []).filter(item => !sent.has(item.file));
    if (remaining.length) this.files.set(owner, remaining); else this.files.delete(owner);
  }

  /** Complete only the exact snapshot acknowledged by the matching session. */
  acknowledge(owner: string, text: string, fileIds: string[] = [], actionCount = 0, retainNavigation = false, signature?: string) {
    const sent = new Set(fileIds);
    const remaining = (this.files.get(owner) ?? []).filter(item => !sent.has(item.id));
    if (remaining.length) this.files.set(owner, remaining); else this.files.delete(owner);
    if (this.owner !== owner) {
      if (!remaining.length && !this.beforeTab.has(owner) && this.requests.has(owner) && this.buffers.get(owner) === text) { this.buffers.delete(owner); this.requests.delete(owner); this.ranges.delete(owner); }
      return false;
    }
    const current = this.beforeTab.get(owner)?.text ?? this.input?.value;
    const actions = [...(this.navigation.get(owner) ?? [])];
    if (this.beforeTab.has(owner) && !this.afterTab.has(owner) && this.input?.value) actions.push({ kind: 'text', text: this.input.value });
    if (!this.input || this.composing || current !== text || remaining.length || this.deferred(owner) || actions.length !== actionCount || signature !== undefined && signature !== JSON.stringify(actions)) return false;
    if (retainNavigation) return true;
    this.release(owner);
    return true;
  }

  acknowledgeNavigation(owner: string, requestId: string, completed: number) {
    if (this.requests.get(owner) !== requestId || !Number.isSafeInteger(completed) || completed < 0) return false;
    const actions = [...(this.navigation.get(owner) ?? [])];
    const pendingText = this.owner === owner && this.input ? this.input.value : this.buffers.get(owner) ?? '';
    if (this.beforeTab.has(owner) && !this.afterTab.has(owner) && pendingText) actions.push({ kind: 'text', text: pendingText });
    if (completed > actions.length) return false;
    this.completedNavigation.set(owner, Math.max(completed, this.completedNavigation.get(owner) ?? 0));
    // A file pasted while the navigation replay was in progress belongs to
    // this owner even when its last action has already been acknowledged.
    if (completed < actions.length || this.deferred(owner)) return false;
    this.release(owner); return true;
  }

  private release(owner: string) {
    this.buffers.delete(owner); this.requests.delete(owner); this.ranges.delete(owner); this.beforeTab.delete(owner); this.navigation.delete(owner); this.afterTab.delete(owner);
    this.completedNavigation.delete(owner);
    if (this.owner !== owner) return;
    // Restoring an earlier buffer must not steal focus from the clicked note.
    // Keep the input armed for the first later keystroke on that same control.
    if (this.armedControl && this.input && this.document.activeElement !== this.input) { this.input.value = ''; this.started = false; return; }
    this.input?.remove(); this.input = undefined; this.owner = undefined; this.started = false; this.armedControl = undefined; this.ready = undefined;
  }

  park() {
    this.endAnticipation();
    if (this.composing && this.input) {
      // Blurring commits the OS composition; keep its control alive through
      // the final input event before parking the owner. A bounded fallback
      // prevents a broken input method from retaining the control forever.
      this.afterComposition = { owner: '', frame: null };
      const input = this.input;
      input.blur();
      if (this.composing && this.input === input && !this.compositionDeadline) this.compositionDeadline = setTimeout(() => {
        this.compositionDeadline = undefined;
        if (this.input !== input || !this.composing) return;
        this.composing = false;
        const next = this.afterComposition; this.afterComposition = undefined;
        if (next) this.select(next.owner, next.frame, next.deferFocus, next.gestureOwner); else this.park();
      }, 5000);
      return;
    }
    clearTimeout(this.compositionDeadline); this.compositionDeadline = undefined;
    if (this.owner && this.input) {
      this.buffers.set(this.owner, this.input.value);
      this.ranges.set(this.owner, { start: this.input.selectionStart, end: this.input.selectionEnd });
    }
    this.owner = undefined;
    this.gesture = undefined;
    this.input?.remove(); this.input = undefined; this.started = false; this.armedControl = undefined; this.pasteControl = undefined; this.waitingInput = false; this.composing = false; this.afterComposition = undefined; this.ready = undefined;
  }
}

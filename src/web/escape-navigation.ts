/** Escape exits one visible interaction, never browser history or background work. */
export const DESKTOP_RETURN_EVENT = 'worka:desktop-return';
export const escapeLayer = { canvas: 1, detail: 32, conversation: 40, panel: 42, desktopMenu: 45, connection: 55, search: 60, annotation: 65, install: 70, imagePreview: 75, confirmation: 80 } as const;
export type EscapeEntry = { priority: number; back: () => unknown; desktop?: () => unknown; element?: () => Element | null; localBack?: boolean };

/** The surface a step back leaves: the highest layer, the last opened among equals. A native top-layer dialog makes all
 * underlying panels inert, so only its own layers count while it is open. */
export function topEscapeEntry(entries: readonly EscapeEntry[], modal: Element | null = null) {
  const candidates = entries.filter(entry => !modal || modal.contains(entry.element?.() ?? null));
  return candidates.reduce<EscapeEntry | undefined>((best, entry) => !best || entry.priority >= best.priority ? entry : best, undefined);
}

export function dispatchEscape(event: KeyboardEvent, entries: readonly EscapeEntry[], modal: Element | null = null) {
  if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  const top = topEscapeEntry(entries, modal);
  if (!top) return;
  event.preventDefault(); // also suppress the native dialog's second cancel action
  if (!event.repeat) top.back();
}

/** Leave each visible surface once; a refused close keeps the remaining surfaces in place. */
export function dispatchDesktop(entries: readonly EscapeEntry[], finish: () => unknown) {
  const layers = [...entries].reverse().sort((a, b) => b.priority - a.priority);
  for (const entry of layers) if ((entry.desktop ?? entry.back)() === false) return false;
  return finish() !== false;
}

/** Just the part of History a layer guard touches. */
export interface LayerHistory {
  readonly state: unknown;
  pushState(data: unknown, unused: string, url?: string | URL | null): void;
  replaceState(data: unknown, unused: string, url?: string | URL | null): void;
  back(): void;
}
const GUARD = 'workaLayer';
/** A removal whose popstate never arrives must not keep the guard off for good. */
const LEAVE_TIMEOUT_MS = 1000;

/**
 * A phone's Back (Android's back button, iOS's edge swipe, the browser's own button) steps out of one visible layer, as
 * Escape does, instead of leaving Worka. While any layer is open, one guard entry sits on top of the page's history: Back
 * takes it, and the caller closes the top layer. When the last layer closes some other way, the guard is taken back off.
 * History never grows past one temporary entry. A routed Worka document delegates to WorkbenchHistory instead.
 */
export class LayerBackGuard {
  private leaving?: number;
  constructor(private readonly history: LayerHistory, location: { readonly href: string }) {}
  private atGuard() {
    const state = this.history.state;
    return typeof state === 'object' && state !== null && (state as Record<string, unknown>)[GUARD] === true;
  }
  /** Bring history in line with whether a layer is open. */
  sync(wanted: boolean, now = Date.now()) {
    if (this.leaving !== undefined && now - this.leaving < LEAVE_TIMEOUT_MS) return;
    this.leaving = undefined;
    if (wanted && !this.atGuard()) this.history.pushState({ [GUARD]: true }, '');
    else if (!wanted && this.atGuard()) { this.leaving = now; this.history.back(); }
  }
  /** On popstate. True when Back took the guard and one layer should close. */
  popped(wanted: boolean) {
    const own = this.leaving !== undefined;
    this.leaving = undefined;
    return !own && wanted && !this.atGuard();
  }
}

import { parseWorkbenchHref } from '@dsh-workbench/runtime';
import type { NavigationOrigin } from './navigation-origin';

export interface WorkbenchHistoryPort {
  readonly state: unknown;
  pushState(data: unknown, unused: string, url?: string | URL | null): void;
  replaceState(data: unknown, unused: string, url?: string | URL | null): void;
  back(): void;
  go(delta: number): void;
}
export interface WorkbenchRouteSnapshot {
  /** Application address, independent of the document's outer query. */
  href: string;
  pageHref: string;
  key: string;
  /** Stable while only the session suffix changes. */
  pageKey: string;
  index: number;
  origin?: NavigationOrigin;
}
interface RouteEntry extends WorkbenchRouteSnapshot {
  scope: string;
  sourceKey: string;
  previousHref?: string;
}
type Navigate = (href: string) => Promise<boolean | string> | boolean | string;
const ROUTE = 'workaRoute';
const LAYER = 'workaLayer';
const stateObject = (state: unknown): Record<string, unknown> => state && typeof state === 'object' ? state as Record<string, unknown> : {};
function routeEntry(state: unknown): RouteEntry | undefined {
  const value = stateObject(state)[ROUTE] as Partial<RouteEntry> | undefined;
  return value && typeof value.scope === 'string' && typeof value.href === 'string'
    && typeof value.pageHref === 'string' && typeof value.key === 'string' && typeof value.pageKey === 'string'
    && Number.isSafeInteger(value.index) ? value as RouteEntry : undefined;
}
let keySequence = 0;
const newKey = () => `${Date.now().toString(36)}-${++keySequence}`;

/** The document owns one history. Iframes only request admitted transitions. */
export class WorkbenchHistory {
  private current: RouteEntry;
  private readonly entries = new Map<number, RouteEntry>();
  private readonly listeners = new Set<() => void>();
  private sequence = 0;
  private restoring = false;
  private removingLayerAt?: number;
  private layerWanted = false;
  private closeLayer?: () => void;
  private pendingPop?: { sequence: number; signature: string };

  constructor(private readonly history: WorkbenchHistoryPort, private readonly location: { readonly href: string }, private readonly sourceKey = 'document') {
    const parsed = this.parseDocument();
    const saved = routeEntry(history.state);
    this.current = saved?.href === parsed.href && saved.sourceKey === sourceKey ? saved : {
      scope: newKey(), sourceKey, href: parsed.href, pageHref: parsed.pageHref, key: newKey(), pageKey: newKey(), index: saved?.index ?? 0,
    };
    this.entries.set(this.current.index, this.current);
    // On reload, keep the guard on a restored entry so setLayer can reuse or remove it.
    if (this.current !== saved) this.write(this.current, true);
  }
  private parseDocument() {
    const href = new URL(this.location.href).hash.slice(1) || '/';
    // Keep malformed incoming addresses visible so the host can render their error.
    return parseWorkbenchHref(href) ?? { href, pageHref: href };
  }
  private documentHref(href: string, desktopId?: string) {
    const url = new URL(this.location.href);
    if (desktopId !== undefined) { url.searchParams.set('desktop', desktopId); url.searchParams.delete('choose'); }
    url.hash = href === '/' ? '' : href;
    return url.href;
  }
  private write(entry: RouteEntry, replace: boolean, desktopId?: string, layer = false) {
    const state: Record<string, unknown> = { ...stateObject(this.history.state), [ROUTE]: entry };
    delete state[LAYER];
    if (layer) state[LAYER] = true;
    this.history[replace ? 'replaceState' : 'pushState'](state, '', this.documentHref(entry.href, desktopId));
  }
  private publish(entry: RouteEntry) {
    this.current = entry;
    this.entries.set(entry.index, entry);
    for (const listener of this.listeners) listener();
  }
  getSnapshot = (): WorkbenchRouteSnapshot => this.current;
  hasPreviousPage() { return this.current.previousHref !== undefined; }
  hasPreviousSessionParent() {
    return this.current.href !== this.current.pageHref && this.current.previousHref === this.current.pageHref;
  }
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  /** Desktop resolution also runs during a pop; it must not create a competing page intent. */
  updateDesktop(desktopId: string) {
    const url = new URL(this.location.href);
    url.searchParams.set('desktop', desktopId); url.searchParams.delete('choose');
    this.history.replaceState(this.history.state, '', url);
  }
  takeNotification() {
    const url = new URL(this.location.href);
    const id = url.searchParams.get('notification');
    if (!url.searchParams.has('notification')) return undefined;
    url.searchParams.delete('notification');
    this.history.replaceState(this.history.state, '', url);
    return id && id.length <= 512 && !/[\u0000-\u001f]/.test(id) ? id : undefined;
  }

  /** Call after the same navigation intent has passed all surface guards. */
  commit(href: string, options: { replace?: boolean; desktopId?: string; origin?: NavigationOrigin } = {}) {
    const target = parseWorkbenchHref(href);
    if (!target) throw new TypeError('无效的 Worka 页面地址');
    const state = this.history.state;
    const atLayer = stateObject(state)[LAYER] === true;
    // A pending Back has moved the browser even while the old page is still displayed.
    const saved = routeEntry(state);
    const base = saved?.scope === this.current.scope && saved.sourceKey === this.sourceKey ? saved : this.current;
    const replace = options.replace === true;
    const currentNoteId = parseWorkbenchHref(this.current.href)?.noteId;
    const origin = options.origin !== undefined
      ? options.origin
      : target.noteId && target.noteId === currentNoteId
        ? this.current.origin
        : undefined;
    const entry: RouteEntry = {
      scope: this.current.scope, sourceKey: this.sourceKey, href: target.href, pageHref: target.pageHref,
      key: newKey(), pageKey: target.pageHref === this.current.pageHref ? this.current.pageKey : newKey(),
      index: replace ? base.index : base.index + 1,
      previousHref: replace ? base.previousHref : base.href,
      ...(origin ? { origin } : {}),
    };
    // A push consumes the temporary guard as its real entry; an in-place replace preserves the guard on top.
    this.write(entry, replace || atLayer, options.desktopId, replace && atLayer);
    this.sequence++;
    if (!replace) {
      this.entries.set(base.index, base);
      for (const index of this.entries.keys()) if (index > base.index) this.entries.delete(index);
    }
    this.publish(entry);
    return entry;
  }

  /** A real visited page is required. Escape must never leave the Worka document. */
  backWithinNote(noteId: string) {
    for (let index = this.current.index - 1; index >= 0; index--) {
      const entry = this.entries.get(index);
      if (!entry || entry.sourceKey !== this.sourceKey || entry.scope !== this.current.scope || parseWorkbenchHref(entry.href)?.noteId !== noteId) return false;
      if (entry.pageHref !== this.current.pageHref) return this.goWithinNote(index - this.current.index, noteId);
    }
    return false;
  }
  /** Router numeric navigation uses actual visited offsets in this source/note. */
  goWithinNote(delta: number, noteId: string) {
    if (!Number.isSafeInteger(delta) || delta === 0 || parseWorkbenchHref(this.current.href)?.noteId !== noteId) return false;
    const target = this.entries.get(this.current.index + delta);
    if (!target || target.sourceKey !== this.sourceKey || parseWorkbenchHref(target.href)?.noteId !== noteId) return false;
    const guardOffset = stateObject(this.history.state)[LAYER] === true ? 1 : 0;
    this.history.go(delta - guardOffset);
    return true;
  }
  /** Previous visited entry's pageHref when within the same Worka session scope. */
  previousPageHref(): string | undefined {
    const target = this.entries.get(this.current.index - 1);
    if (!target || target.sourceKey !== this.sourceKey || target.scope !== this.current.scope) return undefined;
    return target.pageHref;
  }
  /** Previous visited entry's noteId when within the same Worka session scope. */
  previousNoteId(): string | undefined {
    const pageHref = this.previousPageHref();
    return pageHref ? parseWorkbenchHref(pageHref)?.noteId : undefined;
  }
  /** Step back past any sub-routes of `noteId` to the entry that opened it, when `matchesOrigin` holds. */
  stepOutOfNote(noteId: string, matchesOrigin: (entry: { href: string; pageHref: string }) => boolean): boolean {
    let idx = this.current.index - 1;
    while (idx >= 0) {
      const entry = this.entries.get(idx);
      if (!entry || entry.sourceKey !== this.sourceKey || entry.scope !== this.current.scope) return false;
      if (parseWorkbenchHref(entry.href)?.noteId !== noteId) {
        if (!matchesOrigin(entry)) return false;
        const guardOffset = stateObject(this.history.state)[LAYER] === true ? 1 : 0;
        this.history.go((idx - this.current.index) - guardOffset);
        return true;
      }
      idx--;
    }
    return false;
  }
  /** Step back (-1) or forward (+1) across visited Worka pages without ever leaving Worka. */
  step(delta: -1 | 1): boolean {
    const target = this.entries.get(this.current.index + delta);
    if (!target || target.sourceKey !== this.sourceKey || target.scope !== this.current.scope) return false;
    const guardOffset = delta < 0 && stateObject(this.history.state)[LAYER] === true ? 1 : 0;
    this.history.go(delta - guardOffset);
    return true;
  }
  /** Returns false on denied navigation, true when closed or a trusted back was queued. */
  async closeSession(navigate: Navigate): Promise<boolean> {
    if (this.current.href === this.current.pageHref) return false;
    if (this.hasPreviousSessionParent()) { this.history.back(); return true; }
    const sequence = ++this.sequence;
    const parent = this.current.pageHref;
    if (!await navigate(parent) || sequence !== this.sequence) return false;
    this.commit(parent, { replace: true });
    return true;
  }

  /** Temporary controls use at most one guard. Routed pages and sessions use actual entries. */
  setLayer(wanted: boolean, close?: () => void) {
    this.layerWanted = wanted;
    this.closeLayer = close;
    if (this.removingLayerAt !== undefined || this.restoring) return;
    const state = this.history.state;
    // During pop admission the browser is already on the candidate entry.
    // Pushing a guard there would discard the forward path back to the committed page.
    if (routeEntry(state)?.key !== this.current.key) return;
    const atLayer = stateObject(state)[LAYER] === true;
    if (wanted && !atLayer) {
      // pushState replaces the browser's forward branch, including its routes.
      for (const index of this.entries.keys()) if (index > this.current.index) this.entries.delete(index);
      this.write(this.current, false, undefined, true);
    }
    else if (!wanted && atLayer) { this.removingLayerAt = this.current.index; this.history.back(); }
  }

  private restoreCurrent(fromIndex = this.current.index) {
    if (fromIndex !== this.current.index) {
      this.restoring = true;
      this.history.go(this.current.index - fromIndex);
      return;
    }
    this.write(this.current, true);
    this.setLayer(this.layerWanted, this.closeLayer);
  }

  /** Pop/hash navigation applies UI first; rejection restores the committed history position. */
  async handlePop(navigate: Navigate | undefined, forceCurrent = false) {
    const rawTarget = this.parseDocument();
    const state = this.history.state;
    const rawSaved = routeEntry(state);
    const rawComparable = rawSaved?.sourceKey === this.sourceKey && rawSaved.scope === this.current.scope && rawSaved.href === rawTarget.href;
    const slotLatest = rawComparable ? this.entries.get(rawSaved.index) : undefined;
    // A guarded replace leaves the base slot stale. Session canonicalization keeps the key but changes the href.
    const staleSlot = slotLatest?.scope === this.current.scope
      && (slotLatest.key !== rawSaved?.key || slotLatest.href !== rawSaved?.href)
      && stateObject(state)[LAYER] !== true ? slotLatest : undefined;
    if (staleSlot) this.write(staleSlot, true);
    if (this.restoring) { this.restoring = false; this.setLayer(this.layerWanted, this.closeLayer); return; }

    const signature = `${rawTarget.href}:${JSON.stringify(state)}`;
    const pending = this.pendingPop?.sequence === this.sequence ? this.pendingPop : undefined;
    if (signature === pending?.signature) return;
    if (rawSaved?.sourceKey && rawSaved.sourceKey !== this.sourceKey) {
      // A different authenticated backend may contain the same note ID. Its
      // historical address cannot be reinterpreted in this source.
      this.restoreCurrent(rawSaved.index);
      return;
    }
    const saved = staleSlot ?? rawSaved;
    const target = staleSlot ? (parseWorkbenchHref(staleSlot.href) ?? { href: staleSlot.href, pageHref: staleSlot.pageHref }) : rawTarget;
    const comparable = saved?.scope === this.current.scope && saved.href === target.href;
    // The temporary layer shares its page's index. A separate visit can share only its address.
    const sameSlot = comparable && saved.index === this.current.index && target.href === this.current.href;
    // Cold route initialization can run before the requested guard removal lands.
    if (!forceCurrent && this.removingLayerAt !== undefined) {
      const layerIndex = this.removingLayerAt;
      this.removingLayerAt = undefined;
      if (sameSlot) { this.setLayer(this.layerWanted, this.closeLayer); return; }
      // A new route can consume the guard before its cleanup Back lands.
      if (comparable && saved.index >= layerIndex && saved.index < this.current.index) {
        this.restoreCurrent(saved.index);
        return;
      }
    }
    // Returning to the committed slot during admission is a new traversal.
    // Let the router supersede the pending read before it can change the UI.
    if (!forceCurrent && sameSlot && !pending) {
      if (this.layerWanted && stateObject(this.history.state)[LAYER] !== true) this.closeLayer?.();
      // The hook rechecks after the close callback and React's effects. Re-arming
      // here would insert a stale layer while an admitted close is still running.
      return;
    }
    if (!navigate) return;
    const pop = { sequence: ++this.sequence, signature };
    this.pendingPop = pop;
    let admitted: boolean | string = false;
    try { admitted = await navigate(target.href); } catch { /* A failed target keeps the committed page. */ }
    if (this.pendingPop === pop) this.pendingPop = undefined;
    if (pop.sequence !== this.sequence) return;
    const resolved = typeof admitted === 'string' ? parseWorkbenchHref(admitted) : target;
    if (!admitted || !resolved) {
      this.restoreCurrent(comparable ? saved.index : undefined);
      return;
    }
    // A forward entry can outlive an in-place replacement of its previous page.
    const previousHref = comparable ? this.entries.get(saved.index - 1)?.href ?? saved.previousHref : this.current.href;
    const sameAddress = comparable && resolved.href === saved.href;
    const entry: RouteEntry = sameAddress && previousHref === saved.previousHref ? saved : comparable ? {
      ...saved, previousHref, href: resolved.href, pageHref: resolved.pageHref,
      pageKey: resolved.pageHref === saved.pageHref ? saved.pageKey
        : resolved.pageHref === this.current.pageHref ? this.current.pageKey : newKey(),
    } : {
      scope: this.current.scope, sourceKey: this.sourceKey, href: resolved.href, pageHref: resolved.pageHref,
      key: newKey(), pageKey: resolved.pageHref === this.current.pageHref ? this.current.pageKey : newKey(),
      index: this.current.index + 1, previousHref,
    };
    if (!comparable) this.write(entry, true);
    else if (entry !== saved) {
      // Keep any layer guard armed while the session's canonical address was resolving.
      this.history.replaceState({ ...stateObject(this.history.state), [ROUTE]: entry }, '', sameAddress ? undefined : this.documentHref(entry.href));
    }
    this.publish(entry);
  }
  listenWindow(navigate: Navigate | undefined, target: Pick<Window, 'addEventListener' | 'removeEventListener'> = window) {
    let queued = false;
    const changed = () => {
      // Browser traversal dispatches popstate and hashchange for one location.
      if (queued) return;
      queued = true;
      queueMicrotask(() => { queued = false; void this.handlePop(navigate); });
    };
    target.addEventListener('popstate', changed);
    target.addEventListener('hashchange', changed);
    return () => { this.sequence++; target.removeEventListener('popstate', changed); target.removeEventListener('hashchange', changed); };
  }
}

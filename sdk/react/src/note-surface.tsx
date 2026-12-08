import { createPortal } from 'react-dom';
import { Button } from '@realiz3r/worka-ui/components/ui/button';
import {useMessages} from './locale';
import {sdkMessages} from './messages';
import { createContext, useContext, useLayoutEffect, useInsertionEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode, type ButtonHTMLAttributes, type DialogHTMLAttributes } from 'react';
import { BackdropGesture, outsideDialog, notifyListeners, IFRAME_BRIDGE_VERSION } from '@dsh-workbench/runtime/view';
import { checkpointJson, readCheckpoint, identityCheckpoint } from './draft-recovery';
import type { IframeRuntimeBridge } from '@dsh-workbench/runtime/view';
import { NoteDraftController, type NoteDraftOptions } from './note-draft-controller';
export type { NoteDraftOptions, NoteDraftCommand, NoteDraftContext, NoteDraftReceipt, NoteDraftSource, NoteDraftSourceSnapshot, DraftSourceCursor, DraftRevision, NoteDraftCheckpoint } from './note-draft-controller';

// Sequence scope is the bridge/frontend lifetime, including Runtime owner swaps.
const checkpointSequences = new WeakMap<IframeRuntimeBridge, number>();
type DraftOwner = { token: symbol; layer?: symbol; options?: NoteDraftOptions<any>; displayed: boolean };
type OwnedDraft = { id: symbol; controller: NoteDraftController<any>; owners: Map<symbol, DraftOwner>; representative?: symbol; invoker?: { id: symbol; token: symbol; promise?: Promise<boolean> }; preflight?: { token: symbol; promise: Promise<boolean> }; bindScheduled: boolean; clearing: boolean; clearFailed: boolean; persistenceSequence?: number; persistence?: Promise<void>; unsubscribe(): void; publish(): void; rewrite(): void; recover(): void };
type DraftRegistration = { dirty: boolean; saving?: boolean; layer?: symbol; recoveryWarning?: Error };
type DialogRegistration = { routeOwned?: boolean; id: symbol; parent?: symbol; dismiss(): void; blocked(saving: boolean): void; present?(active: boolean): void; element?: HTMLDialogElement };
/** One Runtime owner retains unfinished semantic drafts and OR-reduces guards. */
export class NoteSurfaceRegistry {
  constructor(private bridge?: IframeRuntimeBridge) {}
  readonly drafts = new Map<symbol, DraftRegistration>();
  private layers: DialogRegistration[] = [];
  dialogTarget = () => this.active ? this.layers.filter(layer => !this.layers.some(child => child.parent === layer.id)).at(-1)?.element ?? null : null;
  // Controllers belong to the Runtime, not to rows/filters/Activities. Only
  // unfinished detached responsibilities remain here; this is not history.
  private ownedDrafts = new Map<string, OwnedDraft>();
  private attachments = new Map<symbol, string>();
  private checkpointSequence = 0;
  private nextSequence() {
    if (!this.bridge) return ++this.checkpointSequence;
    const next = (checkpointSequences.get(this.bridge) ?? 0) + 1;
    checkpointSequences.set(this.bridge, next); return next;
  }
  private discardOperations = new Map<string, Promise<void>>();
  // Only unfinished deletion fences, with no value or controller history.
  private discarded = new Map<string, { sequence: number; error?: Error }>();
  private discardWarnings: readonly { key: string; error: Error }[] = [];
  getDiscardWarnings = () => this.discardWarnings;
  private disposed = false;
  private detached: readonly { key: string; controller: NoteDraftController<any> }[] = [];
  getDetached = () => this.detached;
  draftController = <Value,>(key: string): NoteDraftController<Value> | undefined => this.ownedDrafts.get(key)?.controller;
  ownsDraft(id: symbol, controller: NoteDraftController<any>) {
    const key = this.attachments.get(id); return key !== undefined && this.ownedDrafts.get(key)?.controller === controller;
  }
  private representative(owned: OwnedDraft): symbol | undefined {
    const current = owned.representative && owned.owners.get(owned.representative);
    const ready = (owner: DraftOwner) => !owner.options?.source || (owner.options.source.ready && !owner.options.source.error);
    const find = (predicate: (owner: DraftOwner) => boolean) => [...owned.owners].find(([, owner]) => predicate(owner))?.[0];
    if (current?.displayed && ready(current)) return owned.representative;
    return find(owner => owner.displayed && ready(owner)) ?? (current && ready(current) ? owned.representative : undefined)
      ?? find(ready) ?? owned.owners.keys().next().value;
  }
  private bind(owned: OwnedDraft) {
    const representative = this.representative(owned);
    const options = representative && owned.owners.get(representative)?.options;
    const changed = representative !== owned.representative;
    owned.representative = representative;
    if (!options) return;
    const displayed = [...owned.owners.values()].some(owner => owner.displayed);
    if (changed) owned.controller.rebind(options, displayed);
    else owned.controller.attach(options, displayed);
  }
  receiveDraft<Value>(id: symbol, options: NoteDraftOptions<Value>) {
    const key = this.attachments.get(id), owned = key === undefined ? undefined : this.ownedDrafts.get(key), owner = owned?.owners.get(id);
    if (!owned || !owner) return;
    owner.options = options; this.bind(owned);
    // All compatible same-key projections may contribute ordered observations,
    // but only the selected owner supplies executable behavior.
    if (owned.representative !== id && options.source?.cursor && options.source.ready && !options.source.error) owned.controller.receive(options, false);
  }
  displayDraft(id: symbol, displayed: boolean) {
    const key = this.attachments.get(id), owned = key === undefined ? undefined : this.ownedDrafts.get(key), owner = owned?.owners.get(id);
    if (!owned || !owner) return;
    owner.displayed = displayed;
    if ([...owned.owners.values()].some(value => value.displayed)) this.bind(owned);
    else owned.controller.pauseDisplay();
  }
  saveDraft(id: symbol): Promise<boolean> {
    const key = this.attachments.get(id), owned = key === undefined ? undefined : this.ownedDrafts.get(key), owner = owned?.owners.get(id);
    if (!owned || !owner?.options) return Promise.resolve(false);
    const token = owner.token;
    if (owned.preflight) return owned.preflight.promise;
    const recovering = owned.controller.whenRecovered();
    if (recovering) {
      const promise = recovering.then(() => {
        if (this.ownedDrafts.get(key!) !== owned || owned.owners.get(id)?.token !== token) return false;
        owned.preflight = undefined;
        return this.saveDraft(id);
      }).finally(() => { if (owned.preflight?.promise === promise) owned.preflight = undefined; });
      owned.preflight = { token, promise }; return promise;
    }
    if (!owned.controller.hasPending()) {
      // The actual caller owns this invocation. Renders never choose its save
      // closure, and joining a pending command never changes its intent.
      owned.invoker = { id, token };
    }
    const invocation = owned.invoker;
    const promise = owned.controller.save(owner.options);
    if (invocation && !invocation.promise) {
      invocation.promise = promise;
      void promise.then(() => { if (owned.invoker === invocation) owned.invoker = undefined; });
    }
    return promise;
  }
  private notifyScheduled = false;
  private changed() {
    this.discardWarnings = [...this.discarded].filter(([, value]) => value.error).map(([key, value]) => ({ key, error: value.error! }));
    this.detached = [...this.ownedDrafts].filter(([, entry]) => !entry.owners.size && (entry.controller.get().dirty || entry.controller.get().saving || entry.controller.get().conflicted)).map(([key, entry]) => ({ key, controller: entry.controller }));
    // True-deletion insertion cleanup must never schedule React work directly.
    if (!this.notifyScheduled && !this.disposed) { this.notifyScheduled = true; queueMicrotask(() => { this.notifyScheduled = false; if (!this.disposed) notifyListeners(this.listeners); }); }
  }
  ownDraft<Value>(id: symbol, candidate: NoteDraftController<Value>, layer: symbol | undefined, key: string, options?: NoteDraftOptions<Value>) {
    if (this.disposed) return false;
    const identity = key;
    if (this.attachments.has(id) && this.attachments.get(id) !== identity) this.releaseDraft(id);
    let owned = this.ownedDrafts.get(identity);
    const reattaching = !!owned && !owned.owners.size;
    if (!owned) {
      const controller = candidate;
      let recovering = Boolean(this.bridge && key && !this.discarded.has(identity)), released = false, lastCheckpoint: string | undefined;
      const persist = () => {
        if (!this.bridge || !key || recovering || released) return;
        try {
          const checkpoint = controller.checkpoint();
          let json: ReturnType<typeof checkpointJson> | null = null;
          let omitted = false;
          if (checkpoint) {
            try { json = checkpointJson(checkpoint); }
            catch (cause) {
              if (!checkpoint.command || !checkpoint.intent) throw cause;
              json = checkpointJson(identityCheckpoint(checkpoint)); omitted = true;
            }
          }
          const encoded = JSON.stringify(json);
          if (lastCheckpoint === encoded) return;
          lastCheckpoint = encoded;
          const sequence = this.nextSequence();
          owned!.persistenceSequence = sequence; owned!.clearing = !checkpoint; owned!.clearFailed = false;
          const persistence = this.bridge.request(checkpoint ? 'ui.draftCheckpoint' : 'ui.draftClear', checkpoint
            ? { key, sequence, checkpoint: json }
            : { key, sequence }).then(reply => {
              if ((reply as { accepted?: boolean } | undefined)?.accepted !== true) throw new Error('Draft recovery update was not accepted by the host.');
            });
          owned!.persistence = persistence;
          void persistence.then(() => {
              if (this.discarded.get(identity)?.sequence === sequence) { this.discarded.delete(identity); this.changed(); }
              if (!released && owned!.persistenceSequence === sequence) {
                owned!.clearing = false;
                controller.reportRecoveryWarning(omitted ? new Error('Your save can be recovered, but these large local edits cannot be restored if this view closes. Keep the editor open until saving finishes.') : undefined);
                const discarded = this.discarded.get(identity);
                if (discarded && sequence > discarded.sequence) this.discarded.delete(identity);
                owned!.publish();
              }
            }, cause => {
              if (this.discarded.get(identity)?.sequence === sequence) {
                this.discarded.set(identity, { sequence, error: cause instanceof Error ? cause : new Error(String(cause)) }); this.changed();
              }
              if (!released && owned!.persistenceSequence === sequence) {
                owned!.clearing = false; owned!.clearFailed = !checkpoint;
                controller.reportRecoveryWarning(cause instanceof Error ? cause : new Error(String(cause))); owned!.publish();
              }
            });
        } catch (cause) {
          // A local refusal supersedes this entry's earlier RPC, not another
          // draft's acknowledgement. The bridge sequence may have gaps.
          owned!.persistenceSequence = this.nextSequence();
          owned!.clearing = false; owned!.clearFailed = false;
          lastCheckpoint = undefined;
          owned!.persistence = Promise.reject(cause);
          void owned!.persistence.catch(() => {});
          controller.reportRecoveryWarning(cause instanceof Error ? cause : new Error(String(cause)));
        }
      };
      const publish = () => {
        if (released) return;
        recovering = Boolean(this.bridge && key && controller.recoveryBlocked());
        persist();
        const state = controller.get(), dirty = state.dirty, saving = state.saving;
        this.drafts.delete(owned!.id);
        for (const [owner, registration] of owned!.owners) this.drafts.set(owner, { dirty, saving: saving || recovering, layer: registration.layer, recoveryWarning: state.recoveryWarning });
        if (!owned!.owners.size) {
          if (!controller.hasResponsibility()) {
            // A confirmed clean value is not editing history. Only the existing
            // deletion fence survives while its host cleanup is unconfirmed.
            if ((owned!.clearing || owned!.clearFailed) && owned!.persistenceSequence !== undefined) {
              this.discarded.set(identity, { sequence: owned!.persistenceSequence, ...(state.recoveryWarning ? { error: state.recoveryWarning } : {}) });
            }
            this.retireDraft(identity); return;
          }
          this.drafts.set(owned!.id, { dirty, saving: saving || recovering, recoveryWarning: state.recoveryWarning });
        }
        this.changed(); this.publish();
      };
      const unsubscribe = controller.subscribe(publish);
      const recover = () => {
        if (!this.bridge || !key || this.discarded.has(identity)) return;
        void controller.prepareRecovery(async () => {
          const reply: unknown = await this.bridge!.request('ui.draftRecover', { key });
          if (reply && typeof reply === 'object' && 'foreign' in reply && reply.foreign === true) {
            controller.reportRecoveryError(new Error('已忽略另一个代码版本的草稿，请根据当前内容重新编辑'));
            return;
          }
          const recovered = readCheckpoint(reply, key);
          if (!released && recovered) controller.restore(recovered as import('./note-draft-controller').NoteDraftCheckpoint<Value>);
        }).then(() => { if (!released) publish(); });
      };
      owned = { id: Symbol('retained draft'), controller, owners: new Map(), bindScheduled: false, clearing: false, clearFailed: false, publish, recover, rewrite: () => { owned!.clearFailed = false; lastCheckpoint = undefined; publish(); }, unsubscribe: () => { released = true; unsubscribe(); } };
      controller.beforeSubmit = () => owned!.persistence ?? Promise.resolve();
      this.ownedDrafts.set(identity, owned);
      recover();
    }
    if (reattaching && owned.controller.recoveryNeedsRetry()) owned.recover();
    this.attachments.set(id, identity);
    const owner = owned.owners.get(id);
    if (owner) { owner.layer = layer; if (options) owner.options = options; }
    else owned.owners.set(id, { token: Symbol('draft attachment'), layer, options, displayed: true });
    this.bind(owned);
    if (owned.clearFailed) owned.rewrite(); else owned.publish();
    return true;
  }
  releaseDraft(id: symbol) {
    const key = this.attachments.get(id);
    if (key === undefined) return;
    this.attachments.delete(id); this.drafts.delete(id);
    const owned = this.ownedDrafts.get(key);
    if (!owned) return;
    const retired = owned.owners.get(id);
    owned.owners.delete(id);
    if (owned.invoker?.token === retired?.token) owned.controller.cancelUnstarted();
    if (!owned.owners.size || owned.representative === id) {
      owned.controller.detach(owned.invoker?.token === retired?.token || !owned.owners.size);
      owned.representative = undefined;
      if (owned.owners.size && !owned.bindScheduled) {
        owned.bindScheduled = true;
        queueMicrotask(() => { owned.bindScheduled = false; if (this.ownedDrafts.get(key) === owned && owned.owners.size) this.bind(owned); });
      }
    }
    owned.publish();
  }
  private retireDraft(key: string) {
    const owned = this.ownedDrafts.get(key);
    if (!owned) return;
    owned.unsubscribe(); owned.controller.dispose(); this.ownedDrafts.delete(key); this.drafts.delete(owned.id);
    for (const id of owned.owners.keys()) { this.attachments.delete(id); this.drafts.delete(id); }
    this.changed(); this.publish();
  }
  discardDetached(key: string): Promise<void> {
    const owned = this.ownedDrafts.get(key);
    if (!owned || owned.owners.size) return Promise.resolve();
    return this.discardOwned(key);
  }
  private discardOwned(key: string): Promise<void> {
    // User discard releases the live guard immediately, including offline.
    // Disposing first fences every late receipt/checkpoint. Only the unresolved
    // host deletion key/sequence remains; same-Runtime recovery skips it.
    const sequence = this.nextSequence();
    this.discarded.set(key, { sequence });
    this.retireDraft(key);
    return this.clearDiscard(key, sequence);
  }
  retryDiscard(key: string): Promise<void> {
    if (!this.discarded.has(key) || this.ownedDrafts.has(key)) return Promise.resolve();
    const pending = this.discardOperations.get(key);
    if (pending) return pending;
    const sequence = this.nextSequence();
    this.discarded.set(key, { sequence }); this.changed();
    return this.clearDiscard(key, sequence);
  }
  private clearDiscard(key: string, sequence: number): Promise<void> {
    const promise = (async () => {
      try {
        if (this.bridge) {
          const reply: any = await this.bridge.request('ui.draftClear', { key, sequence });
          if (reply?.accepted !== true) throw new Error('Recovery cleanup was not accepted. Retry before restarting this note.');
        }
        if (this.discarded.get(key)?.sequence === sequence) this.discarded.delete(key);
      } catch (cause) {
        const error = cause instanceof Error ? cause : new Error(String(cause));
        if (this.discarded.get(key)?.sequence === sequence) this.discarded.set(key, { sequence, error });
        throw error;
      } finally { this.changed(); }
    })().finally(() => { if (this.discardOperations.get(key) === promise) this.discardOperations.delete(key); });
    this.discardOperations.set(key, promise);
    return promise;
  }
  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    for (const owned of this.ownedDrafts.values()) { owned.unsubscribe(); owned.controller.dispose(); }
    this.ownedDrafts.clear(); this.attachments.clear(); this.discardOperations.clear(); this.discarded.clear(); this.discardWarnings = []; this.drafts.clear(); this.detached = []; this.listeners.clear(); this.layers = [];
    // The provider's layout cleanup clears its authenticated host channel.
    // Do not enqueue an old Runtime's clear after a new owner has published.
  }
  private listeners = new Set<() => void>();
  private active = true;
  private scheduled = false;
  send?: (method: string, params: Record<string, boolean>) => void;
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  isActive = () => this.active;
  setActive(active: boolean) { if (this.active === active) return; this.active = active; notifyListeners(this.listeners); this.syncPresentation(); this.publish(); }
  state() { return { dirty: [...this.drafts.values()].some(draft => draft.dirty), saving: [...this.drafts.values()].some(draft => draft.saving) }; }
  retryRecoveryWarnings() {
    for (const owned of this.ownedDrafts.values()) if (owned.controller.get().recoveryWarning) owned.rewrite();
  }
  recoveryWarningCount(layer?: symbol) {
    // One shared warning stays in the currently interactive surface, including
    // retained edits whose original row or dialog no longer exists.
    const target = this.active ? this.layers.filter(dialog => !this.layers.some(child => child.parent === dialog.id)).at(-1)?.id : undefined;
    return layer === target ? [...this.drafts.values()].filter(draft => draft.recoveryWarning).length : 0;
  }
  publish() { notifyListeners([() => this.send?.('ui.unsavedChanges', this.state()), () => this.send?.('ui.innerDialog', { open: this.active && this.layers.some(layer => !layer.routeOwned) })]); }
  private syncPresentation() {
    // React mounts descendant layout effects first. Native modal top-layer order
    // must instead open parents first and close children first.
    const depth = (layer: DialogRegistration): number => { const parent = this.layers.find(value => value.id === layer.parent); return parent ? depth(parent) + 1 : 0; };
    const ordered = [...this.layers].sort((a, b) => depth(a) - depth(b));
    if (!this.active) ordered.reverse();
    notifyListeners(ordered.map(layer => () => layer.present?.(this.active)));
  }
  registerDialog(dialog: DialogRegistration) {
    this.layers.push(dialog); this.changed(); this.publish();
    if (!this.scheduled) { this.scheduled = true; queueMicrotask(() => { this.scheduled = false; this.syncPresentation(); }); }
    return () => { notifyListeners([() => dialog.present?.(false)]); this.layers = this.layers.filter(layer => layer !== dialog); this.changed(); this.publish(); };
  }
  dismiss(temporaryOnly = false) {
    const top = this.layers.filter(layer => !this.layers.some(child => child.parent === layer.id)).at(-1);
    if (!this.active || !top || (temporaryOnly && top.routeOwned)) return false;
    const drafts = [...this.drafts.values()].filter(draft => draft.layer === top.id);
    if (drafts.some(draft => draft.dirty || draft.saving)) notifyListeners([() => top.blocked(drafts.some(draft => draft.saving))]);
    else notifyListeners([() => top.dismiss()]);
    return true;
  }
  discardDialog(id: symbol) {
    const top = this.layers.filter(layer => !this.layers.some(child => child.parent === layer.id)).at(-1);
    if (!this.active || top?.id !== id) return false;
    if ([...this.drafts.values()].some(draft => draft.layer === id && draft.saving)) {
      top.blocked(true); return false;
    }
    // Explicit discard clears every editor in this dialog, including failed
    // upload queues. Retiring first fences late receipts and failed cleanup.
    for (const [key, owned] of this.ownedDrafts) {
      if ([...owned.owners.values()].some(owner => owner.layer === id)) void this.discardOwned(key).catch(() => {});
    }
    top.dismiss();
    return true;
  }
}
const SurfaceContext = createContext<NoteSurfaceRegistry | undefined>(undefined);
const LayerContext = createContext<symbol | undefined>(undefined);
function useSurface() { const value = useContext(SurfaceContext); if (!value) throw new Error('Note editors and dialogs require RuntimeProvider'); return value; }

function SurfaceButton(props: ButtonHTMLAttributes<HTMLButtonElement>) {
  return <button type="button" className="button button--md button--tertiary" style={{ minHeight: 44, outline: 'revert' }} {...props} />;
}

function DraftRecoveryWarning({ registry, layer }: { registry: NoteSurfaceRegistry; layer?: symbol }) {
  const count = useSyncExternalStore(registry.subscribe, () => registry.recoveryWarningCount(layer), () => 0);
  const m = useMessages(sdkMessages);
  return count ? <p className="worka-draft-recovery-warning" role="status" style={{ margin: 0, padding: '8px 12px', fontSize: 12, lineHeight: 1.6, color: 'var(--foreground, currentColor)', overflowWrap: 'anywhere' }}>{m.draftRecoveryWarning} <SurfaceButton onClick={() => registry.retryRecoveryWarnings()}>{m.retry}</SurfaceButton></p> : null;
}

export function NoteSurfaceProvider({ children, bridge, owner }: { children: ReactNode; bridge?: IframeRuntimeBridge; owner?: object }) {
  const registry = useMemo(() => new NoteSurfaceRegistry(bridge), [bridge, owner]);
  useInsertionEffect(() => () => registry.dispose(), [registry]);
  useLayoutEffect(() => {
    const globalContext = (globalThis as { __DSH_WORKBENCH_CONTEXT__?: { token: string; parentOrigin?: string; mode?: string } }).__DSH_WORKBENCH_CONTEXT__;
    const url = new URL(window.location.href);
    const token = globalContext?.token ?? url.searchParams.get('token');
    const origin = globalContext?.parentOrigin ?? url.searchParams.get('origin') ?? '*';
    if (token && window.parent !== window) registry.setActive(false);
    if (token && window.parent !== window) registry.send = (method, params) => window.parent.postMessage({ bridge: 'dsh-workbench-iframe', version: IFRAME_BRIDGE_VERSION, kind: 'notification', token, method, params }, origin);
    const message = (event: MessageEvent) => {
      const value = event.data;
      if (!token || event.source !== window.parent || (origin !== '*' && event.origin !== origin) || value?.bridge !== 'dsh-workbench-parent' || value.version !== IFRAME_BRIDGE_VERSION || value.kind !== 'notification' || value.token !== token) return;
      if (value.method === 'ui.surfaceActive' && typeof value.params?.active === 'boolean') registry.setActive(value.params.active);
      if (value.method === 'ui.dismissInner') registry.dismiss(true);
    };
    const keydown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.repeat || event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      if (registry.dismiss(Boolean(token && window.parent !== window))) { event.preventDefault(); event.stopPropagation(); }
    };
    window.addEventListener('message', message);
    // document bubble runs after controls and before the injected window bridge.
    document.addEventListener('keydown', keydown);
    registry.publish();
    notifyListeners([() => registry.send?.('ui.surfaceReady', {})]);
    return () => { window.removeEventListener('message', message); document.removeEventListener('keydown', keydown); notifyListeners([() => registry.send?.('ui.unsavedChanges', { dirty: false, saving: false }), () => registry.send?.('ui.innerDialog', { open: false })]); registry.send = undefined; };
  }, [registry]);
  return <SurfaceContext.Provider value={registry}><DraftRecoveryWarning registry={registry} />{children}<DetachedDrafts registry={registry} /></SurfaceContext.Provider>;
}

/** Always reachable even when the business row no longer exists. */
function DetachedDrafts({ registry }: { registry: NoteSurfaceRegistry }) {
  const drafts = useSyncExternalStore(registry.subscribe, registry.getDetached, registry.getDetached);
  const target = useSyncExternalStore(registry.subscribe, registry.dialogTarget, registry.dialogTarget);
  const warnings = useSyncExternalStore(registry.subscribe, registry.getDiscardWarnings, registry.getDiscardWarnings);
  const active = useSyncExternalStore(registry.subscribe, registry.isActive, registry.isActive);
  const m = useMessages(sdkMessages);
  const [discarding, setDiscarding] = useState<string>();
  const [expanded, setExpanded] = useState<string>();
  if ((!drafts.length && !warnings.length) || !active) return null;
  const content = <aside aria-label={drafts.length ? m.detachedDrafts : m.draftRecoveryCleanup} style={{ position: 'fixed', zIndex: 20, insetInline: 8, bottom: 8, padding: 12, maxHeight: '45dvh', background: 'var(--background)', color: 'var(--foreground)', boxShadow: 'var(--shadow-popover)', borderRadius: 'var(--radius)' }}>
    <div style={{ maxHeight: '40dvh', overflowY: 'auto' }}>{drafts.length > 0 && <><strong>{m.detachedDrafts}</strong><p>{m.detachedDraftHelp}</p></>}
      {warnings.map(({ key }, index) => <div key={key} role="alert"><p>{m.discardCleanupWarning} {index + 1}</p><SurfaceButton disabled={!!registry.draftController(key)} onClick={async () => { try { await registry.retryDiscard(key); } catch {} }}>{m.retry}</SurfaceButton></div>)}
      {drafts.map(({ key, controller }, index) => <details key={key} onToggle={event => { if (event.currentTarget.open) setExpanded(key); else setExpanded(current => current === key ? undefined : current); }}><summary>{m.detachedDraftItem} {index + 1}</summary>
        {expanded === key && <DraftValue value={controller.get().value} label={m.detachedDraftValue} selectLabel={m.selectDraft} />}
        {discarding === key ? <div><p role="alert">{m.discardDraftWarning}</p><SurfaceButton onClick={async () => { try { await registry.discardDetached(key); } catch {} finally { setDiscarding(undefined); } }}>{m.confirmDiscardDraft}</SurfaceButton><SurfaceButton onClick={() => setDiscarding(undefined)}>{m.keepDraft}</SurfaceButton></div>
          : <SurfaceButton onClick={() => setDiscarding(key)}>{m.discardDraft}</SurfaceButton>}
      </details>)}
    </div>
  </aside>;
  return target ? createPortal(content, target) : content;
}
function DraftValue({ value, label, selectLabel }: { value: unknown; label: string; selectLabel: string }) {
  const text = useRef<HTMLTextAreaElement>(null);
  let serialized: string;
  try { serialized = typeof value === 'string' ? value : JSON.stringify(value, null, 2) ?? String(value); }
  catch { serialized = String(value); }
  return <div><textarea ref={text} readOnly aria-label={label} value={serialized} style={{ boxSizing: 'border-box', width: '100%', minHeight: 80 }} /><SurfaceButton onClick={() => { text.current?.focus(); text.current?.select(); }}>{selectLabel}</SurfaceButton></div>;
}

export function useDraftEditor<Value, Input = any, Result = any>(options: NoteDraftOptions<Value, Input, Result>) {
  const registry = useSurface();
  const layer = useContext(LayerContext);
  const id = useMemo(() => Symbol('draft'), []);
  const attachment = useMemo(() => ({ active: true }), [registry, options.key]);
  const candidate = useMemo(() => new NoteDraftController(options), [registry, options.key]);
  // Read-only during render. A discarded render never inserts a Runtime entry.
  const getController = () => registry.draftController<Value>(options.key) ?? candidate;
  const controller = useSyncExternalStore(registry.subscribe, getController, getController);
  useLayoutEffect(() => { registry.ownDraft(id, controller, layer, options.key, options); }, [registry, controller, id, layer]);
  useLayoutEffect(() => { registry.displayDraft(id, true); return () => registry.displayDraft(id, false); }, [registry, controller, id]);
  useLayoutEffect(() => { registry.receiveDraft(id, options); });
  // Insertion cleanup runs for an actual deletion/key change, including deletion
  // of an already hidden Activity. Layout/passive cleanup also runs on hide and
  // therefore cannot detach the editor. The Runtime retains unfinished work.
  // This callback never schedules React work or reads the DOM.
  useInsertionEffect(() => { attachment.active = true; return () => { attachment.active = false; registry.releaseDraft(id); }; }, [registry, options.key, id, attachment]);
  const state = useSyncExternalStore(controller.subscribe, controller.get, controller.get);
  const save = useMemo(() => {
    let pending: Promise<boolean> | undefined, guarded: Promise<boolean> | undefined;
    return () => {
      if (!attachment.active || !registry.ownsDraft(id, controller)) return Promise.resolve(false);
      const result = registry.saveDraft(id);
      if (result !== pending) { pending = result; guarded = result.then(saved => attachment.active && saved); }
      return guarded!;
    };
  }, [registry, controller, id, attachment]);
  const edit = useMemo(() => ({
    set: (value: Value | ((previous: Value) => Value)) => { if (attachment.active && registry.ownsDraft(id, controller)) controller.set(value); },
    reset: () => { if (attachment.active && registry.ownsDraft(id, controller)) controller.reset(); },
  }), [registry, controller, id, attachment]);
  return { ...state, result: state.result as Result | undefined, getResult: () => attachment.active && registry.ownsDraft(id, controller) ? controller.get().result as Result | undefined : undefined, ...edit, save };
}

export type NoteDialogProps = Pick<DialogHTMLAttributes<HTMLDialogElement>, 'className' | 'style'> & { open: boolean; routeOwned?: boolean; onOpenChange(open: boolean): void; label: string; children: ReactNode };
/** Controlled native dialog. Registration survives delayed onOpenChange callbacks. */
export function NoteDialog({ open, routeOwned = false, onOpenChange, label, children, ...presentation }: NoteDialogProps) {
  const registry = useSurface();
  const parent = useContext(LayerContext);
  const id = useMemo(() => Symbol('dialog'), []);
  const element = useRef<HTMLDialogElement>(null);
  const backdrop = useRef(new BackdropGesture());
  const callback = useRef(onOpenChange); callback.current = onOpenChange;
  const requested = useRef(false);
  const m = useMessages(sdkMessages);
  const [blocked, setBlocked] = useState<'dirty' | 'saving'>();
  useLayoutEffect(() => {
    if (!open) { requested.current = false; setBlocked(undefined); return; }
    const dialog = element.current;
    if (!dialog) return;
    let previousFocus: HTMLElement | null = null;
    return registry.registerDialog({ id, parent, routeOwned, element: dialog,
      dismiss: () => { if (!requested.current) { requested.current = !routeOwned; callback.current(false); } },
      blocked: saving => setBlocked(saving ? 'saving' : 'dirty'),
      present: active => {
        if (active && !dialog.open) {
          previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
          dialog.showModal();
        } else if (!active && dialog.open) {
          backdrop.current.cancel();
          const restore = document.activeElement === document.body || dialog.contains(document.activeElement);
          dialog.close();
          const containingDialog = previousFocus?.closest('dialog');
          if (restore && previousFocus?.isConnected && (!containingDialog || containingDialog.open)) previousFocus.focus({ preventScroll: true });
        }
      },
    });
  }, [registry, id, parent, open, routeOwned]);
  return <dialog {...presentation} ref={element} aria-label={label} onCancel={event => { if (event.target !== event.currentTarget) return; event.preventDefault(); event.stopPropagation(); registry.dismiss(); }} onPointerDownCapture={event => { backdrop.current.start(event, event.target === event.currentTarget && outsideDialog(event, event.currentTarget.getBoundingClientRect()), !registry.isActive()); }}
    onPointerMoveCapture={event => backdrop.current.move(event)} onPointerCancel={() => backdrop.current.cancel()}
    onPointerUp={event => { if (backdrop.current.finish(event, event.target === event.currentTarget && outsideDialog(event, event.currentTarget.getBoundingClientRect()), !registry.isActive())) registry.dismiss(); }}>
    <LayerContext.Provider value={id}><DraftRecoveryWarning registry={registry} layer={id} />{children}</LayerContext.Provider>
    {blocked && <div style={{ flexShrink: 0, padding: 'var(--ui-gutter-compact)', color: 'var(--foreground)' }}><p role="alert">{blocked === 'saving' ? m.saving : m.dirty}</p>{blocked === 'dirty' && <>
      <p>{m.discardDialogHelp}</p>
      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="destructive" style={{ minHeight: 'var(--ui-touch)' }} onClick={() => registry.discardDialog(id)}>{m.discardDialog}</Button>
        <Button type="button" variant="secondary" style={{ minHeight: 'var(--ui-touch)' }} onClick={() => setBlocked(undefined)}>{m.keepDraft}</Button>
      </div>
    </>}</div>}
  </dialog>;
}

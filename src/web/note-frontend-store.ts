import type { ComponentProps, HTMLAttributes, RefObject } from 'react';
import type { RuntimeNoteFrame } from './RuntimeNoteFrame';
import type { SurfaceLeaveCapability } from './surface-navigation';

export type FrontendFrameProps = ComponentProps<typeof RuntimeNoteFrame> & {
  /** Host-owned catalog text; never infer a summary from arbitrary note state. */
  compactSummary?: string;
  compactPurpose?: string;
};
export type CanvasFrontendEvents = Pick<HTMLAttributes<HTMLElement>, 'onPointerDownCapture' | 'onPointerMoveCapture' | 'onPointerUpCapture' | 'onClickCapture'>;
type SlotMode = 'compact' | 'expanded';
type Slot = { element: HTMLDivElement; props: FrontendFrameProps; live: { props: FrontendFrameProps } };
type Compact = { element: HTMLDivElement; order: number; events?: CanvasFrontendEvents };
export type FrontendEntry = {
  compact?: Compact;
  slots: Partial<Record<SlotMode, Slot>>;
  target?: HTMLDivElement;
  detail?: RefObject<SurfaceLeaveCapability>;
  revision: number;
  started?: boolean;
  /** The expanded document's last reported backplane, shared by its host surfaces. */
  surfaceBackground?: string;
  status: { dirty: boolean; saving: boolean; inner: boolean };
};

const frameCallbacks = ['onOpenSession', 'onClose', 'onUnsavedChange', 'onSavingChange', 'onInnerDialogChange', 'onExpand', 'onActivate'] as const;
function equalProps<T extends object>(a: T, b: T) {
  const keys = Object.keys(a) as Array<keyof T>;
  return keys.length === Object.keys(b).length && keys.every(key => Object.is(a[key], b[key]));
}

/** Membership, presentation and geometry have different consumers and lifetimes. */
export function createFrontendStore() {
  const entries = new Map<string, FrontendEntry>();
  let ids: string[] = [];
  const listeners = new Set<() => void>();
  const noteListeners = new Map<string, Set<() => void>>();
  const geometryListeners = new Set<(id: string) => void>();
  const membership = () => { ids = [...entries.keys()]; for (const cb of listeners) cb(); };
  const ensure = (id: string) => {
    let entry = entries.get(id);
    if (!entry) { entry = { slots: {}, revision: 0, status: { dirty: false, saving: false, inner: false } }; entries.set(id, entry); }
    return entry;
  };
  const changed = (id: string, geometry = false) => {
    const entry = entries.get(id);
    if (entry) entry.revision++;
    if (ids.length !== entries.size) membership();
    for (const cb of noteListeners.get(id) ?? []) cb();
    if (geometry) for (const cb of geometryListeners) cb(id);
  };
  const prune = (id: string) => {
    const entry = entries.get(id);
    if (entry && !entry.compact && !entry.slots.expanded && !entry.detail) entries.delete(id);
    changed(id, true);
  };
  return {
    entries, ids: () => ids,
    revision: (id: string) => entries.get(id)?.revision ?? -1,
    subscribe: (cb: () => void) => { listeners.add(cb); return () => { listeners.delete(cb); }; },
    subscribeNote: (id: string, cb: () => void) => { const set = noteListeners.get(id) ?? new Set(); set.add(cb); noteListeners.set(id, set); return () => { set.delete(cb); if (!set.size) noteListeners.delete(id); }; },
    subscribeGeometry: (cb: (id: string) => void) => { geometryListeners.add(cb); return () => { geometryListeners.delete(cb); }; },
    compact(id: string, value: Compact) {
      const entry = ensure(id);
      if (entry.compact && equalProps(entry.compact, value)) return;
      const geometry = entry.compact?.element !== value.element || entry.compact?.order !== value.order;
      entry.compact = value; changed(id, geometry);
    },
    removeCompact(id: string, element: HTMLElement) {
      const entry = entries.get(id);
      if (entry?.compact?.element !== element) return;
      delete entry.compact; delete entry.slots.compact; prune(id);
    },
    slot(id: string, mode: SlotMode, value: { element: HTMLDivElement; props: FrontendFrameProps }) {
      const entry = ensure(id), previous = entry.slots[mode];
      const live = previous?.live ?? { props: value.props };
      const oldProps = live.props;
      live.props = value.props;
      const props = { ...value.props };
      // Callback identities are not presentation. Stable delegates read only the
      // latest committed slot, so parent closures stay fresh without waking frames.
      for (const key of frameCallbacks) {
        if (!value.props[key]) continue;
        const callback = previous?.props[key] ?? ((...args: never[]) => (live.props[key] as ((...args: never[]) => unknown) | undefined)?.(...args));
        Object.assign(props, { [key]: callback });
      }
      const geometry = !previous || previous.element !== value.element || oldProps.active !== value.props.active || oldProps.visible !== value.props.visible || oldProps.height !== value.props.height;
      if (!previous || previous.element !== value.element || !equalProps(previous.props, props)) {
        entry.slots[mode] = { element: value.element, props, live };
        changed(id, geometry);
      }
      // Detail's initial effects reset its local guards. Reconcile after each
      // committed slot update, even when no frontend presentation changed.
      if (mode === 'expanded') {
        value.props.onUnsavedChange?.(entry.status.dirty);
        value.props.onSavingChange?.(entry.status.saving);
        value.props.onInnerDialogChange?.(entry.status.inner);
      }
    },
    removeSlot(id: string, mode: SlotMode, element: HTMLElement) {
      const entry = entries.get(id);
      if (entry?.slots[mode]?.element !== element) return;
      delete entry.slots[mode];
      if (mode === 'expanded') prune(id); else changed(id, true);
    },
    detail(id: string, capability: RefObject<SurfaceLeaveCapability>) {
      const entry = ensure(id); entry.detail = capability;
      if (ids.length !== entries.size) membership();
      return () => { const current = entries.get(id); if (current?.detail !== capability) return; delete current.detail; prune(id); };
    },
    target(id: string, element: HTMLDivElement | null) {
      const entry = entries.get(id); if (!entry || entry.target === (element ?? undefined)) return;
      entry.target = element ?? undefined; changed(id, true);
    },
    status(id: string, field: 'dirty' | 'saving' | 'inner', value: boolean) {
      const entry = entries.get(id); if (!entry || entry.status[field] === value) return;
      entry.status[field] = value;
      const props = entry.slots.expanded?.props;
      if (field === 'dirty') props?.onUnsavedChange?.(value);
      if (field === 'saving') props?.onSavingChange?.(value);
      if (field === 'inner') props?.onInnerDialogChange?.(value);
      changed(id);
    },
    started(id: string) {
      const entry = entries.get(id); if (!entry || entry.started) return;
      entry.started = true;
      changed(id, true);
    },
    surfaceBackground(id: string, color?: string) {
      const entry = entries.get(id); if (!entry || entry.surfaceBackground === color) return;
      entry.surfaceBackground = color;
      changed(id);
    },
  };
}
export type FrontendStore = ReturnType<typeof createFrontendStore>;

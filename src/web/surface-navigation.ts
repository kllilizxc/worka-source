import { ui } from './ui-copy';
import { notifyListeners, reportObserverError } from '@dsh-workbench/runtime/internal';
import type { DetailNavigation } from './note-detail-navigation';
/** Host-only admission: authors register drafts through RuntimeProvider, never destinations. */
export type SurfaceDestination = { kind: 'note' | 'desktop' | 'conversation' | 'close' | 'clear' | 'release' | 'programmatic'; id?: string; sourceNoteId?: string };
export type SurfaceNavigationIntent = Readonly<{ sequence: number; destination: SurfaceDestination }>;
export type SurfaceLeaveCapability = { requestLeave(): boolean; protected(): boolean; interactionBlocked?(): boolean; readEditing?(): { dirty: boolean; saving: boolean } };
export class SurfaceNavigationBlocked extends Error {
  constructor() { super(ui("请先关闭内部对话框，并保存或还原当前便笺的修改后再切换。")); this.name = 'SurfaceNavigationBlocked'; }
}
export class SurfaceNavigationCoordinator {
  private sequence = 0;
  private listeners = new Set<() => void>();
  subscribe(listener: () => void) { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  changed() { notifyListeners(this.listeners); }
  private registrations = new Map<string, SurfaceLeaveCapability>();
  private editingSurfaces = new Map<symbol, { noteId: string; read(): { dirty: boolean; saving: boolean } }>();
  registerEditing(noteId: string, read: () => { dirty: boolean; saving: boolean }) {
    const key = Symbol(noteId);
    this.editingSurfaces.set(key, { noteId, read }); this.changed();
    return () => { this.editingSurfaces.delete(key); this.changed(); };
  }
  private editingState(noteId: string) {
    const capability = this.registrations.get(noteId);
    const states = [capability?.readEditing?.() ?? { dirty: capability?.protected() ?? false, saving: false },
      ...[...this.editingSurfaces.values()].filter(surface => surface.noteId === noteId).map(surface => surface.read())];
    return { dirty: states.some(state => state.dirty), saving: states.some(state => state.saving),
      explicitDirty: states.some(state => state.dirty && !state.saving) };
  }
  editingSnapshot() {
    const ids = new Set([...this.registrations.keys(), ...[...this.editingSurfaces.values()].map(surface => surface.noteId)]);
    return [...ids].flatMap(noteId => {
      const state = this.editingState(noteId);
      return state.dirty || state.saving ? [{ noteId, dirty: state.dirty, saving: state.saving && !state.explicitDirty }] : [];
    });
  }
  private detailViews = new Map<string, { navigation?: DetailNavigation; scroll: Record<string, number> }>();
  detailView(noteId: string) { return this.detailViews.get(noteId); }
  rememberDetailView(noteId: string, navigation: DetailNavigation) {
    const previous = this.detailViews.get(noteId);
    this.detailViews.delete(noteId);
    this.detailViews.set(noteId, { navigation: { ...navigation, blocked: undefined }, scroll: previous?.scroll ?? {} });
    if (this.detailViews.size > 200) this.detailViews.delete(this.detailViews.keys().next().value!);
  }
  rememberDetailScroll(noteId: string, tab: string, top: number) {
    if (!Number.isFinite(top) || top < 0) return;
    const view = this.detailViews.get(noteId);
    if (view) view.scroll[tab] = top;
  }
  constructor(private activeNotes: () => readonly string[]) {}
  register(noteId: string, capability: SurfaceLeaveCapability) {
    this.registrations.set(noteId, capability); this.changed();
    return () => { if (this.registrations.get(noteId) === capability) { this.registrations.delete(noteId); this.changed(); } };
  }
  begin(destination: SurfaceDestination): SurfaceNavigationIntent { return { sequence: ++this.sequence, destination }; }
  current(intent: SurfaceNavigationIntent) { return intent.sequence === this.sequence; }
  protected(noteId: string) { const state = this.editingState(noteId); return state.dirty || state.saving || (this.registrations.get(noteId)?.protected() ?? false); }
  /** Conversation overlays keep business editors mounted, and only the note owning an inner dialog may open a session from inside it. */
  admitConversation(intent: SurfaceNavigationIntent) {
    return this.current(intent) && !this.activeNotes().some(id => id !== intent.destination.sourceNoteId && this.registrations.get(id)?.interactionBlocked?.());
  }
  /** Re-read guards immediately before commit; no blocked destination is queued or replayed. */
  admit(intent: SurfaceNavigationIntent, noteIds: readonly string[] = this.activeNotes()) {
    if (!this.current(intent)) return false;
    for (const noteId of noteIds) {
      try {
        if (this.registrations.get(noteId)?.requestLeave() === false) return false;
        if ([...this.editingSurfaces.values()].some(surface => surface.noteId === noteId && (surface.read().dirty || surface.read().saving))) return false;
      }
      catch (cause) { reportObserverError(cause); return false; }
    }
    return this.current(intent);
  }
  commit(intent: SurfaceNavigationIntent, apply: () => void, noteIds?: readonly string[]) {
    if (!this.admit(intent, noteIds)) return false;
    apply(); return true;
  }
  cancel() { this.sequence++; }
}

/** Presentation belongs to a surface/session pair, never to message arrival order. */
export type ConversationView = 'preview' | 'peek' | 'expanded';
export type ConversationSurfaceBinding = { surfaceId: string; sessionId: string };
export type ConversationPresentation = {
  view: ConversationView;
  explicitlyCollapsed: boolean;
  hasMessages: boolean;
};
export type ConversationPresentationEvent =
  | { type: 'history'; hasMessages: boolean }
  | { type: 'focus' | 'hover'; allowEmpty?: boolean }
  | { type: 'collapse'; manual?: boolean }
  | { type: 'leave' | 'expand' };

const initial = (): ConversationPresentation => ({ view: 'preview', explicitlyCollapsed: false, hasMessages: false });
export const conversationSurfaceKey = (binding: ConversationSurfaceBinding) => JSON.stringify([binding.surfaceId, binding.sessionId]);

export function transitionPresentation(state: ConversationPresentation, event: ConversationPresentationEvent): ConversationPresentation {
  switch (event.type) {
    case 'history': return { ...state, hasMessages: event.hasMessages };
    case 'collapse': return { ...state, view: 'preview', explicitlyCollapsed: event.manual !== false };
    case 'expand': return { ...state, view: 'expanded', explicitlyCollapsed: false };
    // Ordinary empty conversations stay quiet; Home can explicitly open its mascot editor.
    case 'focus': return state.hasMessages || event.allowEmpty ? { ...state, view: 'expanded', explicitlyCollapsed: false } : state;
    case 'hover': return (state.hasMessages || event.allowEmpty) && state.view === 'preview' ? { ...state, view: 'peek' } : state;
    case 'leave': return state.view === 'peek' ? { ...state, view: 'preview' } : state;
  }
}

/** Binding changes invalidate delayed hover callbacks and late native notifications. */
export class ConversationSurfaceController {
  private readonly presentations = new Map<string, ConversationPresentation>();
  private binding?: ConversationSurfaceBinding;
  private generation = 0;
  select(binding: ConversationSurfaceBinding) {
    const key = conversationSurfaceKey(binding);
    if (!this.binding || conversationSurfaceKey(this.binding) !== key) {
      this.binding = binding;
      this.generation++;
      const saved = this.presentations.get(key) ?? initial();
      // Switching bindings returns to rest unless the host explicitly expands; hover is also transient.
      this.presentations.set(key, saved.view !== 'preview' ? { ...saved, view: 'preview' } : saved);
    }
    return this.generation;
  }
  get current() { return this.binding ? this.presentations.get(conversationSurfaceKey(this.binding))! : undefined; }
  dispatch(generation: number, event: ConversationPresentationEvent) {
    if (!this.binding || generation !== this.generation) return false;
    const key = conversationSurfaceKey(this.binding);
    this.presentations.set(key, transitionPresentation(this.presentations.get(key)!, event));
    return true;
  }
  clear() { this.binding = undefined; this.generation++; this.presentations.clear(); }
}

/** Resting shows only the composer; hovering lifts the recent messages this far above it. */
export const CONVERSATION_PEEK_HEIGHT = 340;
/** Normal previews yield space to the keyboard/composer before clipping note actions. */
export function previewHeight(view: ConversationView, availableHeight: number, composerHeight: number) {
  const remaining = Math.max(0, availableHeight - composerHeight);
  if (view === 'expanded') return remaining;
  return view === 'peek' ? Math.min(CONVERSATION_PEEK_HEIGHT, Math.max(0, remaining - 48)) : 0;
}

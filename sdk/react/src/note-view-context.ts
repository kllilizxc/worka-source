import { createContext } from 'react';
import type { ResourceSource } from './resource-source';
import type { JsonValue, NoteMetadata, NoteReadiness, StoreSnapshot } from '@dsh-workbench/runtime/view';

export type WidgetMode = 'compact' | 'expanded';
export type WidgetLayout = { width: number; maxHeight: number };
export interface NoteViewContextValue {
  metadata: NoteMetadata & { id: string };
  mode: WidgetMode;
  focus?: string;
  focusRequestId?: number;
  layout: Readonly<WidgetLayout>;
  /** Shared by configuration readers; owned by the mounted note lifecycle. */
  configSource?: ResourceSource<StoreSnapshot<Record<string, JsonValue>>>;
}
export const NoteViewContext = createContext<NoteViewContextValue | undefined>(undefined);
/** Shared note-level configuration subscription; one stream serves every reader in the note. */
export const NoteConfigContext = createContext<ResourceSource<StoreSnapshot<Record<string, JsonValue>>> | undefined>(undefined);
/** Shared note-level readiness subscription; one stream serves gate and bindings readers in the note. */
export const NoteReadinessContext = createContext<ResourceSource<NoteReadiness> | undefined>(undefined);
/** Shared note-level record-link subscription; one stream serves every row in the note. */
export const RecordLinksContext = createContext<ResourceSource<JsonValue> | undefined>(undefined);
/** Scoped to a presentation branch; shared-root reads remain independent. */
export const NoteDisplayContext = createContext(true);
/** True when the note or its owning desktop has background follow-up paused. */
export const NotePausedContext = createContext(false);

export interface NoteViewCapabilities { lifecycle: 1; state: 'query' }
const viewCapabilities = Symbol.for('worka.note-view-capabilities');
export function setNoteViewCapabilities(target: unknown, capabilities: NoteViewCapabilities): void {
  Object.defineProperty(target, viewCapabilities, { value: Object.freeze(capabilities) });
}
export function getNoteViewCapabilities(View: unknown): NoteViewCapabilities | undefined {
  return (View as { [viewCapabilities]?: NoteViewCapabilities } | undefined)?.[viewCapabilities];
}

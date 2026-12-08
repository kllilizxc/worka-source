import { useCallback, useContext, useEffect, useState, useSyncExternalStore } from 'react';
import type { CommentContextV1 } from '../comment-contract';
import type { SessionSummary } from '../protocol';
import type { RecordAddress } from '../record-resolver';
import { useWorkbenchClient } from './connection-context';
import { NoteNavigation, ResourceClientContext } from './runtime-contexts';
import { ui } from './ui-copy';
import { useResourceValue } from './use-resource-value';

/** Strong note-provided item identities, never geometry, identify a record. */
export function markedRecord(context: CommentContextV1): RecordAddress | undefined {
  const candidates = context.surfaces.flatMap(surface => {
    const semantic = surface.semantic;
    const recordId = semantic?.itemId ?? (semantic?.dataAttr?.endsWith('-id') ? semantic.dataValue : undefined);
    return surface.noteId && recordId ? [{ noteId: surface.noteId, recordId }] : [];
  });
  const distinct = new Map(candidates.map(value => [JSON.stringify(value), value]));
  return distinct.size === 1 ? [...distinct.values()][0] : undefined;
}

/** A record with zero or several owners still uses the resolver's Home fallback. */
export function annotationRoute(noteId: string | undefined, record: RecordAddress | undefined): import('../conversation-reference-contract').RecordMessageRoute | undefined {
  if (!noteId) return undefined;
  return { record: record ?? { noteId }, target: record ? 'owner' : 'note' };
}

/** Resolve the fixed destination label for a point-and-tell mark through the shared owner lookup. */
export function useAnnotationTargetLabel(
  noteId: string | undefined,
  noteTitle: string | undefined,
  record: RecordAddress | undefined,
  useRoute: boolean,
  probePending: boolean,
) {
  const navigation = useContext(NoteNavigation), resources = useContext(ResourceClientContext), client = useWorkbenchClient();
  const read = useCallback(() => noteId ? navigation?.routes?.get(noteId) : undefined, [navigation, noteId]);
  const subscribe = useCallback((listener: () => void) => noteId ? navigation?.routes?.subscribe(noteId, listener) ?? (() => {}) : () => {}, [navigation, noteId]);
  const location = useSyncExternalStore(subscribe, read, read);
  const context = useResourceValue<{ record: RecordAddress; label: string; sessions: SessionSummary[] } | null>(
    resources, 'note.recordTarget', noteId && location && !record && useRoute ? { noteId, pathname: location.pathname } : null,
  );
  const addressKey = record ? JSON.stringify(record) : '';
  const [lookup, setLookup] = useState<{ key: string; sessions?: SessionSummary[]; error?: boolean }>();
  useEffect(() => {
    if (!record) return;
    let live = true;
    void client.rpc('session.list', { record }).then(
      sessions => { if (live) setLookup({ key: addressKey, sessions }); },
      () => { if (live) setLookup({ key: addressKey, error: true }); },
    );
    return () => { live = false; };
  }, [client, addressKey]);
  if (!noteId) return undefined;
  const resolvedRecord = record ?? (useRoute ? context.value?.record : undefined);
  const sessions = record ? (lookup?.key === addressKey ? lookup.sessions : undefined) : context.value?.sessions;
  const owner = sessions?.length === 1 ? sessions[0] : undefined;
  const pending = Boolean(probePending || (record && (lookup?.key !== addressKey || (!lookup.sessions && !lookup.error)))
    || (!record && useRoute && (!location || context.loading || context.stale || context.error !== undefined)));
  const title = pending ? ui('正在查找会话…')
    : !resolvedRecord ? noteTitle ?? ui('便笺对话')
    : !owner ? 'Home'
    : owner.title ?? context.value?.label ?? owner.id;
  return { title, target: resolvedRecord ? ('owner' as const) : ('note' as const) };
}

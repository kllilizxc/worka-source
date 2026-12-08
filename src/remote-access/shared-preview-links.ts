import type { CoreStore } from '../core/store';
import type { NoteRecord } from '../core/types';
import type { PreviewManager } from '../preview';
import type { ManagedPreviews, ManagedPreviewTarget } from '../preview/managed-target';
import { managedPreviewTarget } from '../preview/managed-target';

export function watchSharedPreviews(core: Pick<CoreStore, 'subscribe'>, previews: Pick<PreviewManager, 'watch'>, listener: () => void) {
  const unwatch = previews.watch(listener);
  const unsubscribe = core.subscribe(event => {
    // Record-backed links can change while both notes and the preview process stay live.
    if (event.changes.some(({table}) => table === 'states' || table === 'notes' || table === 'note_db')) listener();
  });
  return () => { unwatch(); unsubscribe(); };
}

/** Authored paths describe a reciprocal business relationship, never a visitor-supplied destination. */
export interface SharedPreviewLink {
  entries: string;
  targetNoteId: string;
  targetEntryKey: string;
  targetEntries: string;
  sourceNoteId: string;
  sourceEntryKey: string;
  urls: string;
}
export interface RelatedSharedPreview {
  sourceEntry: string;
  targetNoteId: string;
  target: ManagedPreviewTarget;
}
type Core = Pick<CoreStore, 'getNote' | 'readRecord'>;
const forbidden = new Set(['__proto__', 'prototype', 'constructor']);
function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
function path(value: unknown, selector: string): unknown {
  for (const part of selector.split('.')) {
    if (forbidden.has(part) || !record(value) || !Object.hasOwn(value, part)) return undefined;
    value = value[part];
  }
  return value;
}
function candidateAt(value: unknown, key: string): unknown {
  if (!Array.isArray(value)) return record(value) && Object.hasOwn(value, key) ? value[key] : undefined;
  // Candidate receivers store ordered rows. Identity is the authored key, never the array index.
  const matches = value.filter(item => record(item) && Object.hasOwn(item, 'key') && item.key === key);
  return matches.length === 1 ? matches[0] : undefined;
}
function urls(value: unknown, selector: string): string[] {
  const parts = selector.split('.');
  let values: unknown[] = [value];
  for (const part of parts) {
    values = values.flatMap(item => !record(item) ? [] : part === '*'
      ? Object.entries(item).filter(([key]) => !forbidden.has(key)).slice(0, 32).map(([, child]) => child)
      : Object.hasOwn(item, part) && !forbidden.has(part) ? [item[part]] : []);
    if (values.length > 32) return [];
  }
  return values.filter((item): item is string => typeof item === 'string');
}

export function parseSharedPreviewLinks(value: unknown): SharedPreviewLink[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 8) throw Error('共享预览关联需要最多 8 条明确路径声明');
  const names = ['entries', 'targetNoteId', 'targetEntryKey', 'targetEntries', 'sourceNoteId', 'sourceEntryKey', 'urls'];
  return value.map(item => {
    if (!record(item) || Object.keys(item).length !== names.length || names.some(name => {
      const selector = item[name];
      if (typeof selector !== 'string' || selector.length > 160) return true;
      const parts = selector.split('.');
      return parts.length > 8 || parts.some(part => forbidden.has(part) || !(name === 'urls' && part === '*') && !/^[A-Za-z0-9_-]+$/.test(part));
    })) throw Error('共享预览关联路径无效');
    return { ...item } as unknown as SharedPreviewLink;
  });
}

/** Called again at admission and on preview access. An unrelated live process never grants access. */
export async function relatedSharedPreviews(core: Core, previews: ManagedPreviews, source: NoteRecord,
  links: readonly SharedPreviewLink[], targetAllowsPreviews: (note: NoteRecord) => Promise<boolean>, selection?: {key:string}|{url:string}, readState:(note:NoteRecord)=>Promise<{value:unknown;revision:string}|undefined> = note=>core.readRecord('states',note.stateRef)): Promise<RelatedSharedPreview[]> {
  if (!source.desktopId || typeof source.activeDirectory !== 'string' || typeof source.codeVersion !== 'string' || source.archived || !source.codeVersion) return [];
  const sourceState = await readState(source);
  const result: RelatedSharedPreview[] = [];
  for (const link of links) {
    const entries = path(sourceState?.value, link.entries);
    if (!record(entries)) continue;
    for (const [sourceEntry, entry] of Object.entries(entries)) {
      if (forbidden.has(sourceEntry)) continue;
      const noteId = path(entry, link.targetNoteId), candidateKey = path(entry, link.targetEntryKey);
      if (typeof noteId !== 'string' || typeof candidateKey !== 'string' || forbidden.has(candidateKey)) continue;
      const targetNote = (await core.getNote(noteId))?.value;
      if (!targetNote || targetNote.id === source.id || targetNote.desktopId !== source.desktopId
        || targetNote.archived || !targetNote.codeVersion || typeof targetNote.activeDirectory !== 'string' || typeof targetNote.codeVersion !== 'string'
        || !await targetAllowsPreviews(targetNote)) continue;
      const targetState = await readState(targetNote);
      const candidates = path(targetState?.value, link.targetEntries);
      const candidate = candidateAt(candidates, candidateKey);
      if (path(candidate, link.sourceNoteId) !== source.id || path(candidate, link.sourceEntryKey) !== sourceEntry) continue;
      for (const url of urls(candidate, link.urls)) {
        let target: ManagedPreviewTarget;
        try {
          target = await managedPreviewTarget(previews, noteId, selection ?? { url });
          if (new URL(url).origin !== target.upstream.origin) continue;
        } catch { continue; }
        // Do not publish a relation read across a concurrent state/ownership change.
        const [latestSource, latestTarget, latestSourceState, latestTargetState] = await Promise.all([
          core.getNote(source.id), core.getNote(noteId), readState(source), readState(targetNote),
        ]);
        if (!latestSource || !latestTarget || latestSource.value.archived || latestTarget.value.archived
          || !latestSource.value.codeVersion || !latestTarget.value.codeVersion
          || latestSource.value.desktopId !== source.desktopId || latestTarget.value.desktopId !== source.desktopId
          || latestSource.value.stateRef !== source.stateRef || latestTarget.value.stateRef !== targetNote.stateRef
          || latestSource.value.activeDirectory !== source.activeDirectory || latestTarget.value.activeDirectory !== targetNote.activeDirectory
          || latestSource.value.codeVersion !== source.codeVersion || latestTarget.value.codeVersion !== targetNote.codeVersion
          || latestSourceState?.revision !== sourceState?.revision || latestTargetState?.revision !== targetState?.revision || !target.alive()) continue;
        if (!result.some(item => item.sourceEntry === sourceEntry && item.target.key === target.key)) result.push({ sourceEntry, targetNoteId: noteId, target });
        if (selection || result.length >= 32) return result;
      }
    }
  }
  return result;
}

import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { JsonValue, RecordCommitWrite } from './core/types';
import { initializeNoteConfig } from './note-config';
import { runNoteCreation, type NoteCreationOutcome } from './note-creation-operation';
import type { NotePublication } from './note-publication';
import { clean, conversationRoleValue, isObject, optionalText, skillNames, text } from './service-helpers';
import { DEFAULT_COMPACT_HEIGHT, DEFAULT_COMPACT_WIDTH, DEFAULT_VIEW, findFreeSlot } from './widget-layout';
import type { Caller } from './application/contracts';

/** Explicit application ports; the composition root is never a dependency. */
export interface NoteCreationCapabilities {
  readonly core: import('./core/store').CoreStore;
  readonly dataRoot: string;
  readonly desktopSources?: import('./desktop-source-project').DesktopSourceProjects;
  readonly desktops: import('./desktops').Desktops;
  readonly engine?: import('./application/contracts').CodeEngine | undefined;
  readonly noteView: import('./application/queries').WorkbenchQueries['noteView'];
}

function bigrams(value: string) {
  const s = value.toLowerCase().replace(/[\s\p{P}]+/gu, '');
  return s.length < 2 ? new Set(s ? [s] : []) : new Set(Array.from({ length: s.length - 1 }, (_, i) => s.slice(i, i + 2)));
}
export function likeness(a: string, b: string) {
  const x = bigrams(a), y = bigrams(b);
  if (!x.size || !y.size) return 0;
  let shared = 0; for (const gram of x) if (y.has(gram)) shared++;
  return 2 * shared / (x.size + y.size);
}
/** Existing notes on the desk whose name or purpose reads like the new one. */
export async function similarNotes(app: Pick<NoteCreationCapabilities, 'core'>, desktopId: string | undefined, name: string, purpose?: string, excludeId?: string) {
  const rows = await app.core.listNotes(desktopId ? { desktopId } : {});
  return rows.map(({ value: note }) => ({ note, score: Math.max(likeness(name, note.name), purpose && note.purpose ? likeness(purpose, note.purpose) : 0) }))
    .filter(({ note, score }) => note.id !== excludeId && score >= 0.5).sort((a, b) => b.score - a.score).slice(0, 3)
    .map(({ note }) => clean({ noteId: note.id, name: note.name, purpose: note.purpose }) as { noteId: string; name: string; purpose?: string });
}

export type CreateNote = (input: Record<string, unknown>, caller: Caller, options?: NoteCreationOptions) => ReturnType<typeof createNote>;
export interface NoteCreationOptions {
  compactSize?: NotePublication['compactSize'];
  template?: TemplateCreation;
}
export interface TemplateCreation {
  prepare(): Promise<{
    name: string;
    desktopId?: string;
    compactSize?: NotePublication['compactSize'];
    presentationLocale?: string;
    state?: JsonValue;
    install(noteId: string, directory: string, beforeActivation: () => Promise<void>): Promise<void | NoteCreationOutcome>;
  }>;
  initialize?: (noteId: string, completion: RecordCommitWrite) => Promise<void>;
  /** Diagnostic only, after creation and initial documents have committed. */
  afterComplete?: import('./runtime/compact-check').CompactChecker;
}

/** A conversation bubble's footprint on the canvas, for placing a draft beside it. */
const BUBBLE_SIZE = { width: 220, height: 56 };
// Selection and persistence of a slot must be atomic with other creations on the same desk.
const slotQueues = new WeakMap<NoteCreationCapabilities['core'], Map<string, Promise<unknown>>>();
async function placeNote(core: NoteCreationCapabilities['core'], desktopId: string, work: () => Promise<void>) {
  let queues = slotQueues.get(core);
  if (!queues) slotQueues.set(core, queues = new Map());
  const previous = queues.get(desktopId) ?? Promise.resolve();
  const task = previous.catch(() => undefined).then(work);
  queues.set(desktopId, task);
  try { await task; } finally { if (queues.get(desktopId) === task) queues.delete(desktopId); }
}

export async function createNote(app: NoteCreationCapabilities, input: Record<string, unknown>, caller: Caller, { template, compactSize }: NoteCreationOptions = {}) {
  const requestedNear = optionalText(input.near);
  const state = (input.initialState === undefined ? input.state : input.initialState) as JsonValue | undefined;
  const stateRef = optionalText(input.stateRef);
  const request = template ? { requestId: input.requestId, template: input } : input;
  let nearIgnored = false;
  const { id, requestId, activationError, check } = await runNoteCreation(app, request, caller, { stateRef, ownsState: state !== undefined || !stateRef }, async (id, beforeActivation, reserveDirectory) => {
    // A completed receipt can be read even after the source skill was removed.
    const prepared = await template?.prepare();
    const desktopId = await app.desktops.resolve(prepared?.desktopId ?? optionalText(input.desktopId), caller);
    const name = prepared?.name ?? text(input.name ?? input.title, 'name'), purpose = optionalText(input.purpose);
    // A neighbour on another desk cannot anchor this one: place it by the free-slot rule instead of failing the call.
    const near = requestedNear && (await app.core.getNote(requestedNear))?.value.desktopId === desktopId ? requestedNear : undefined;
    // `near` may also be a conversation bubble on this desk: a draft lands beside the talk it came from.
    // Conversation bubbles on this desk take space too, so a new note never lands on one.
    const bubbles = (await app.core.listSessions()).filter(row => row.value.desktopId === desktopId && row.value.canvasPosition)
      .map(row => ({ noteId: row.key, x: row.value.canvasPosition!.x, y: row.value.canvasPosition!.y, width: BUBBLE_SIZE.width, height: BUBBLE_SIZE.height }));
    const bubble = requestedNear && !near ? bubbles.find(item => item.noteId === requestedNear) : undefined;
    nearIgnored = !!requestedNear && !near && !bubble;
    const skills = input.skills === undefined ? undefined : skillNames(input.skills);
    const callerSession = caller.sessionId ? (await app.core.getSession(caller.sessionId))?.value : undefined;
    const cwd = optionalText(input.cwd) ?? callerSession?.cwd;
    const conversationRole = input.conversationRole === undefined ? undefined : conversationRoleValue(input.conversationRole);
    const directory = await app.desktopSources?.noteDirectory(desktopId, id, optionalText(input.desktopSourceKey)) ?? resolve(app.dataRoot, 'notes', id);
    await reserveDirectory(directory, desktopId);
    if (!template) {
      await writeFile(resolve(directory, 'README.md'), `# ${name}\n\n${purpose ?? ''}\n\n随包的可编辑示例在 templates/starter-note/。创建示例、修改和验收步骤见系统提示中的作者指南「最小可运行路径」。\n`);
      await writeFile(resolve(directory, 'worka-note.json'), JSON.stringify({ schemaVersion: 1, name: '便笺' }, null, 2));
    }
    const desktop = await app.desktops.get(desktopId);
    const bindCreatorSession = caller.kind === 'agent' && callerSession && !callerSession.noteId && callerSession.scope !== 'workspace'
      && !callerSession.skillConnectionId && !callerSession.delegationId && desktop.homeSessionId !== callerSession.id;
    await app.core.createNote(clean({ id, name, desktopId, presentationLocale: prepared?.presentationLocale, followingPaused: input.followingPaused === true, skills, cwd, conversationRole, workspaceId: optionalText(input.workspaceId), purpose, stateRef, codePath: directory, canvasHidden: input.canvasHidden === true || undefined, ...(bindCreatorSession ? { mainSessionId: callerSession.id } : {}), sourceSessionId: caller.sessionId ?? (caller.kind === 'user' ? optionalText(input.sourceSessionId) : undefined), sourceToolCallId: caller.kind === 'agent' && caller.sessionId ? caller.toolCallId : undefined }), prepared?.state ?? state);
    if (bindCreatorSession) {
      await app.core.updateRecord<import('./core/types').SessionRef>('sessions', callerSession.id, current => current ? (current.noteId ? current : { ...current, noteId: id }) : { ...callerSession, noteId: id });
    }
    if (!template) await initializeNoteConfig(app.core, id, undefined, true);
    await placeNote(app.core, desktopId, async () => {
      const canvas = await app.core.getCanvas(desktopId);
      const camera = (await app.desktops.get(desktopId)).camera ?? { x: 54, y: 76, scale: 1 };
      const requestedView = caller.kind === 'user' && isObject(input.viewport) ? input.viewport : undefined;
      const view = requestedView && [requestedView.x, requestedView.y, requestedView.width, requestedView.height].every(value => typeof value === 'number' && Number.isFinite(value))
        && Number(requestedView.width) > 0 && Number(requestedView.height) > 0
        ? requestedView as { x: number; y: number; width: number; height: number }
        : { x: -camera.x / camera.scale, y: -camera.y / camera.scale, width: DEFAULT_VIEW.width / camera.scale, height: DEFAULT_VIEW.height / camera.scale };
      const size = prepared?.compactSize ?? compactSize ?? { width: DEFAULT_COMPACT_WIDTH, height: DEFAULT_COMPACT_HEIGHT };
      const slot = findFreeSlot([...canvas.layouts.filter(row => row.key !== id).map(row => row.value), ...bubbles], canvas.groups.map(row => ({ id: row.key, bounds: row.value.bounds })), near ?? bubble?.noteId, size, view);
      await app.core.setLayout(id, { ...slot, ...size });
    });
    const outcome = await prepared?.install(id, directory, beforeActivation);
    if (outcome?.activationError !== undefined && template?.initialize) throw new Error(outcome.activationError);
    await app.desktopSources?.registerNote(desktopId, id);
    return outcome;
  }, template?.initialize, template?.afterComplete);
  const note = (await app.core.getNote(id))!;
  const similar = await similarNotes(app, note.value.desktopId, note.value.name, note.value.purpose, id);
  return { ...await app.noteView(note, null), requestId, ...(activationError === undefined ? {} : { activationError }), ...(check ? { check } : {}), ...(similar.length ? { similar } : {}), ...(nearIgnored ? { nearIgnored: requestedNear } : {}) };
}

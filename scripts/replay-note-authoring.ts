import { basename, join } from 'node:path';
import type { NoteRecord } from '../src/core/types';
import { MEMORY_NOTE_PURPOSE } from '../src/memory-note';
import { containsText, type AuthoringObservations, type AuthoringOperation, type AuthoringScenario } from '../src/replay-authoring-checks';
import type { Sample } from '../src/replay-evidence';
import type { ResourceSnapshot } from '../src/resources/types';
import type { RpcCallArguments } from '../src/rpc-methods';
import { Database } from './replay-sqlite';
import { replayRecordValue } from './replay-note-facts';

interface Host { rpc<T = unknown>(...args: RpcCallArguments): Promise<T> }

/** Include archived/hidden duplicates in the count. Only a visible active card can be the target. */
function deskRecords(dataRoot: string, desktopId: string) {
  const db = new Database(join(dataRoot, 'state.sqlite'), { readonly: true });
  try {
    const rows = db.prepare("SELECT value FROM u_workbench_notes WHERE CASE WHEN json_extract(value,'$.__dshWorkbenchRecord') = 1 THEN json_extract(value,'$.value.desktopId') ELSE json_extract(value,'$.desktopId') END = ?").all(desktopId);
    // The reference extension may add its managed memory reader after the
    // blank desk snapshot. It is infrastructure, not an agent-created card.
    // Only the durable owner record identifies it; all unknown or agent-owned
    // notes still count, including archived and hidden duplicates.
    const memory = db.prepare("SELECT value FROM u_workbench_records WHERE key = ?").get('memory:reference-note');
    const memoryId = memory ? replayRecordValue(memory.value)?.noteId : undefined;
    const all = rows.map(row => replayRecordValue(row.value) as NoteRecord);
    const ignored = all.filter(note => note.id === memoryId && note.purpose === MEMORY_NOTE_PURPOSE && !note.sourceSessionId && !note.sourceToolCallId);
    const ignoredIds = ignored.map(note => note.id);
    const pendingReader = !memoryId && all.some(note => note.purpose === MEMORY_NOTE_PURPOSE && !note.sourceSessionId && !note.sourceToolCallId);
    return { all, notes: all.filter(note => !ignoredIds.includes(note.id)), ignoredIds, pendingReader };
  } finally { db.close(); }
}
/** The owner writes its record immediately after creating the card; never guess during that gap. */
async function settledDeskRecords(dataRoot: string, desktopId: string) {
  let snapshot = deskRecords(dataRoot, desktopId);
  for (let i = 0; snapshot.pendingReader && i < 30; i++) {
    await new Promise(resolve => setTimeout(resolve, 100));
    snapshot = deskRecords(dataRoot, desktopId);
  }
  return snapshot;
}
const visible = (note: NoteRecord) => !note.archived && !note.canvasHidden && !!note.codeVersion;
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
async function query(host: Host, noteId: string, name: string, input: { done?: boolean } = {}) {
  const snapshot = await host.rpc<ResourceSnapshot>('note.query.revalidate', { noteId, name, input });
  if (snapshot.error || snapshot.stale || snapshot.data === undefined) throw new Error(`Authoring replay could not read ${name}: ${snapshot.error ?? 'no current result'}`);
  return snapshot.data;
}

/** Discover the actual published queries rather than assuming a data-note `document` query. */
export async function publicQueryNames(host: Host, noteId: string): Promise<string[]> {
  const description = await host.rpc<{ capabilities?: { queries?: Array<{ name: string; visibility?: string }> } }>('note.describe', { noteId });
  const queries = description.capabilities?.queries ?? [];
  return [...new Set(queries.filter(item => typeof item.name === 'string' && item.name && item.visibility !== 'private')
    .map(item => item.name))].slice(0, 64);
}

interface Fixture {
  scenario: AuthoringScenario; dataRoot: string; desktopId: string; beforeIds: string[]; ignoredInfrastructureIds: string[];
  fixture?: AuthoringObservations['fixture']; readable?: AuthoringObservations['readable'];
}
export async function prepareAuthoring(host: Host, scenario: AuthoringScenario, dataRoot: string, desktopId: string): Promise<Fixture> {
  const snapshot = await settledDeskRecords(dataRoot, desktopId);
  const before = snapshot.notes;
  const result: Fixture = { scenario, dataRoot, desktopId, beforeIds: snapshot.all.map(n => n.id), ignoredInfrastructureIds: snapshot.ignoredIds };
  if (scenario === 'modify') {
    const [v1] = before;
    if (before.length !== 1 || !visible(v1)) throw new Error('Authoring fixture requires one active V1 note');
    const items: NonNullable<AuthoringObservations['fixture']>['items'] = [];
    for (const [title, done] of [['银杏草图', true], ['松果草图', false]] as const) {
      const added = await host.rpc('action.invoke', { noteId: v1.id, action: 'add', input: { title }, requestId: `fixture-add-${v1.id}-${items.length}` });
      if (!object(added) || typeof added.id !== 'string' || !added.id) throw new Error('Fixture add did not return a record ID');
      const id = added.id;
      if (done) await host.rpc('action.invoke', { noteId: v1.id, action: 'complete', input: { id }, requestId: `fixture-complete-${v1.id}` });
      items.push({ id, title, done });
    }
    const listed = await query(host, v1.id, 'list');
    const rows = object(listed) && Array.isArray(listed.items) ? listed.items : [];
    if (rows.length !== 2 || items[0].id === items[1].id || !items.every(want => rows.some(have =>
      object(have) && have.id === want.id && have.title === want.title && have.done === want.done))) throw new Error('V1 did not retain both fixture records');
    result.fixture = { noteId: v1.id, version: v1.codeVersion!, items };
  } else if (before.length) throw new Error('Authoring measurement requires an empty desk');
  return result;
}

/** Record the first poll that really read every pasted byte. No runner-side content writes. */
export async function observeReadable(host: Host, fixture: Fixture, markdown: string, sentAt: number) {
  if (fixture.readable || fixture.scenario !== 'markdown') return;
  const notes = deskRecords(fixture.dataRoot, fixture.desktopId).notes;
  if (notes.length !== 1 || !visible(notes[0])) return;
  const names = await publicQueryNames(host, notes[0].id).catch(() => [] as string[]);
  for (const name of names) {
    const data = await query(host, notes[0].id, name).catch(() => undefined);
    if (containsText(data, markdown)) {
      fixture.readable = { noteId: notes[0].id, ms: Date.now() - sentAt };
      return;
    }
  }
}

/** Retain just the operation facts consumed by deterministic checks. Source file bodies are not evidence of activation. */
function operationEvidence(ops: readonly AuthoringOperation[], noteId?: string): AuthoringOperation[] {
  const result: AuthoringOperation[] = [];
  for (const op of ops) {
    const value = object(op.result) ? op.result : undefined;
    if (op.method === 'code.save' || op.method === 'code.activate') {
      const names = (paths: unknown): string[] | undefined => Array.isArray(paths)
        ? paths.filter((path): path is string => typeof path === 'string').map(path => basename(path)) : undefined;
      result.push({ ...op, input: { noteId: op.input.noteId, sourceVersion: op.input.sourceVersion,
        paths: names(op.input.paths), deleteFiles: names(op.input.deleteFiles) },
        result: value && { accepted: value.accepted, ok: value.ok, version: value.version, candidateVersion: value.candidateVersion, error: value.error,
          actual: object(value.actual) ? value.actual : object(value.check) ? value.check.actual : undefined } });
    } else if (op.method === 'skill.instantiate' || op.method === 'note.create') {
      result.push({ ...op, input: { skillId: op.input.skillId, presentation: op.input.presentation },
        result: value && { id: value.id, note: object(value.note) ? { id: value.note.id } : undefined,
          activation: value.activation, ok: value.ok, error: value.error } });
    } else if (op.input.noteId === noteId && ['action.invoke', 'note.query', 'note.query.revalidate'].includes(op.method)) result.push(op);
  }
  return result;
}

export async function finishAuthoring(host: Host, fixture: Fixture, operations: readonly AuthoringOperation[], sample: Sample, sentAt: number, runId: string): Promise<AuthoringObservations> {
  const snapshot = await settledDeskRecords(fixture.dataRoot, fixture.desktopId);
  const after = snapshot.notes;
  const [note] = fixture.scenario === 'modify' ? after.filter(n => n.id === fixture.fixture?.noteId) : after.filter(n => !fixture.beforeIds.includes(n.id));
  const ignoredInfrastructureIds = [...new Set([...fixture.ignoredInfrastructureIds, ...snapshot.ignoredIds])];
  const observed: AuthoringObservations = { runId, beforeIds: fixture.beforeIds, afterIds: snapshot.all.map(n => n.id),
    ignoredInfrastructureIds, reads: [], operations: operationEvidence(operations, note?.id), fixture: fixture.fixture };
  if (!note || after.length !== 1) return observed;
  observed.noteId = note.id;
  if (!visible(note)) return observed;
  observed.version = note.codeVersion;
  const read = async (name: string, input: { done?: boolean } = {}) => {
    try {
      const data = await query(host, note.id, name, input);
      observed.reads.push({ noteId: note.id, name, input, data });
      return data;
    } catch (error) {
      (observed.errors ??= []).push(`Reading ${name} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  if (fixture.scenario === 'markdown') {
    try { observed.publicQueries = await publicQueryNames(host, note.id); }
    catch (error) { (observed.errors ??= []).push(`Discovering public queries failed: ${String(error)}`); }
    let found = false;
    for (const name of observed.publicQueries ?? []) {
      // A public query may require parameters. A failed optional probe does
      // not invalidate another public query that exposes the complete text.
      try {
        const data = await query(host, note.id, name);
        observed.reads.push({ noteId: note.id, name, input: {}, data });
        if (sample.markdown && containsText(data, sample.markdown)) { found = true; break; }
      } catch { /* Probe other public queries. */ }
    }
    observed.readable = fixture.readable ?? (found ? { noteId: note.id, ms: Date.now() - sentAt } : undefined);
  } else if (fixture.scenario === 'reading') {
    await read('summary');
  } else {
    await read('list');
    if (fixture.scenario === 'modify') {
      await read('list', { done: true });
      await read('list', { done: false });
    }
  }
  return observed;
}

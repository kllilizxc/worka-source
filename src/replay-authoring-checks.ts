import { z } from 'zod';

export const authoringScenarios = ['ideas', 'reading', 'modify', 'markdown'] as const;
export type AuthoringScenario = typeof authoringScenarios[number];
export interface AuthoringOperation { method: string; input: Record<string, unknown>; result?: unknown; error?: string; errorClass?: string }

const id = z.string().min(1);
const operation = z.object({ method: id, input: z.record(z.string(), z.unknown()), result: z.unknown().optional(), error: z.string().optional(), errorClass: z.string().optional() });
const observation = z.object({
  runId: id, beforeIds: z.array(id), afterIds: z.array(id), ignoredInfrastructureIds: z.array(id).optional(), noteId: id.optional(), version: id.optional(),
  operations: z.array(operation), errors: z.array(z.string()).optional(),
  reads: z.array(z.object({ noteId: id, name: id, input: z.record(z.string(), z.unknown()), data: z.unknown() })),
  /** An authoritative note.describe snapshot of the target's public query names. */
  publicQueries: z.array(id).optional(),
  fixture: z.object({ noteId: id, version: id, items: z.array(z.object({ id, title: id, done: z.boolean() })) }).optional(),
  readable: z.object({ noteId: id, ms: z.number().int().nonnegative() }).optional(),
});
export type AuthoringObservations = z.infer<typeof observation>;

const idea = z.object({ id, title: id, done: z.boolean() });
const list = z.object({ items: z.array(idea) });
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
export function containsText(value: unknown, markdown: string): boolean {
  return value === markdown || (!!value && typeof value === 'object' && Object.values(value).some(child => containsText(child, markdown)));
}

// Mutation receipts can report a failed operation in a normally returned RPC result.
function succeeded(op: AuthoringOperation) {
  return op.error === undefined && op.result !== undefined && op.input.dryRun !== true
    && !(object(op.result) && (op.result.ok === false || op.result.accepted === false || op.result.error
      || (op.result.executionId && op.result.status !== 'completed')));
}

// An empty final list alone proves nothing about delete. Follow the same ID across all three mutations.
function exercisedIdea(ops: AuthoringOperation[], noteId: string): boolean {
  let phase = 0, recordId: unknown;
  for (const op of ops) {
    if (op.input.noteId !== noteId || !succeeded(op)) continue;
    const input = op.input.input;
    if (op.method === 'action.invoke' && object(input)) {
      if (phase === 0 && op.input.action === 'add' && input.title === '月桥草图' && object(op.result) && typeof op.result.id === 'string') {
        recordId = op.result.id; phase++;
      } else if (phase === 2 && op.input.action === 'complete' && input.id === recordId) phase++;
      else if (phase === 4 && op.input.action === 'remove' && input.id === recordId) return true;
    } else if ((phase === 1 || phase === 3) && ['note.query', 'note.query.revalidate'].includes(op.method) && op.input.name === 'list'
        && object(op.result) && !op.result.error && op.result.stale === false) {
      const parsed = list.safeParse(op.result.data);
      if (parsed.success && parsed.data.items.some(row => row.id === recordId && row.title === '月桥草图' && row.done === (phase === 3))) phase++;
    }
  }
  return false;
}

/** Recompute all checks from the scoped reads and operation results in a saved replay row. */
export function checkAuthoring(scenario: AuthoringScenario, raw: unknown, sample: { prompt?: string; markdown?: string }, runId?: string): { missing: string[]; failed: string[]; operations?: AuthoringOperation[] } {
  const missing: string[] = [], failed: string[] = [];
  const parsed = observation.safeParse(raw);
  if (!parsed.success) return { missing: ['valid note observations'], failed };
  const { noteId, version, operations, reads, publicQueries, fixture, readable } = parsed.data;
  const ignored = new Set(parsed.data.ignoredInfrastructureIds ?? []);
  const beforeIds = parsed.data.beforeIds.filter(id => !ignored.has(id));
  const afterIds = parsed.data.afterIds.filter(id => !ignored.has(id));
  if (ignored.has(noteId ?? '') || operations.some(op => succeeded(op) && object(op.result) &&
    (op.method === 'note.create' && typeof op.result.id === 'string' && ignored.has(op.result.id)
      || op.method === 'skill.instantiate' && object(op.result.note) && typeof op.result.note.id === 'string' && ignored.has(op.result.note.id))))
    failed.push('agent-created note cannot be ignored as infrastructure');
  if (parsed.data.errors?.length) missing.push(...parsed.data.errors);
  if (parsed.data.runId !== runId) failed.push('observations belong to a different measured turn');
  const edit = scenario === 'modify';
  if ((edit ? beforeIds.length !== 1 : beforeIds.length !== 0) || afterIds.length !== 1 || afterIds[0] !== noteId
    || (edit && beforeIds[0] !== noteId)) failed.push('one specific note on the measured desk');
  if (!noteId || !version) return { missing, failed: [...failed, 'active note with a version'], operations };
  if (!edit && !operations.some(op => succeeded(op) && object(op.result) && ((op.method === 'note.create' && op.result.id === noteId)
    || (op.method === 'skill.instantiate' && object(op.result.note) && op.result.note.id === noteId)))) failed.push('created note ID from an agent operation');
  const read = (name: string, done?: boolean) => {
    const result = reads.find(q => q.noteId === noteId && q.name === name && q.input.done === done);
    if (!result || result.data === undefined) missing.push(`read ${name}(${done ?? ''}) on target note`);
    return result?.data;
  };
  if (scenario === 'ideas') {
    if (!exercisedIdea(operations, noteId)) failed.push('agent add, complete and remove with observed list transitions');
    const final = list.safeParse(read('list'));
    if (!final.success || final.data.items.length) failed.push('list is empty after delete');
  } else if (scenario === 'reading') {
    const result = z.object({ items: z.array(z.object({ title: z.string(), rating: z.number() })), count: z.number() }).safeParse(read('summary'));
    if (!operations.some(op => op.input.noteId === noteId && op.method === 'action.invoke' && op.input.action === 'addBook'
      && object(op.input.input) && op.input.input.title === '纸上天文台' && op.input.input.rating === 4
      && succeeded(op))) failed.push('agent recorded the book on the target note');
    if (!result.success || result.data.count !== 1 || result.data.items.length !== 1 || result.data.items[0].title !== '纸上天文台'
      || result.data.items[0].rating !== 4) failed.push('stored book, rating and count');
  } else if (edit) {
    if (!fixture) missing.push('pre-edit fixture');
    else {
      if (fixture.noteId !== noteId || fixture.version === version || fixture.items.length !== 2 || new Set(fixture.items.map(x => x.id)).size !== 2
        || !fixture.items.some(x => x.title === '银杏草图' && x.done) || !fixture.items.some(x => x.title === '松果草图' && !x.done)) failed.push('two identified records in the active V1');
      for (const done of [undefined, true, false]) {
        const actual = list.safeParse(read('list', done));
        const expected = fixture.items.filter(row => done === undefined || row.done === done);
        if (!actual.success || actual.data.items.length !== expected.length || expected.some(want =>
          !actual.data.items.some(item => item.id === want.id && item.title === want.title && item.done === want.done))) failed.push(`retained records for filter ${done ?? 'all'}`);
      }
    }
    if (!operations.some(op => op.input.noteId === noteId && op.method === 'code.activate'
        && !op.error && object(op.result) && op.result.accepted === true && op.result.ok !== false && op.result.version === version))
      failed.push('successful activation of current version during edit');
  } else {
    const publicNames = new Set(publicQueries ?? []);
    if (!publicNames.size) missing.push('public query catalog for the target note');
    if (!sample.markdown || !sample.prompt?.endsWith(sample.markdown) || !reads.some(row =>
      row.noteId === noteId && publicNames.has(row.name) && containsText(row.data, sample.markdown!)))
      failed.push('exact pasted Markdown in a public query');
    if (!readable) missing.push('time to readable text');
    else if (readable.noteId !== noteId) failed.push('readable text belonged to different note');
    if (!operations.some(op => op.method === 'note.create' && succeeded(op) && object(op.result) && op.result.id === noteId))
      failed.push('Markdown requires a purpose-built note, not a generic data template');
    if (!operations.some(op => op.method === 'code.activate' && succeeded(op) && object(op.result)
      && op.result.version === version && object(op.result.actual) && op.result.actual.status === 'verified'))
      failed.push('authored and activated note with verified actual view');
  }
  return { missing, failed, operations };
}

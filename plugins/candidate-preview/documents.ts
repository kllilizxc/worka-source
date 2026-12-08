import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import type {PreviewWorkflowContext} from '../../src/domain-ports/preview-workflow';
import type {PreviewDocumentReader} from '../../src/preview/documents';
import type {CandidateSpec, Data} from '../../templates/candidate-preview/model';
import {candidateDocument} from '../../templates/candidate-preview/document';

const clean = <T>(value: T): T => JSON.parse(JSON.stringify(value));
const business = <T>(row: unknown): T | undefined => {
  if (!row) return;
  const {id: _id, view: _view, ...value} = row as Record<string, unknown>;
  return value as T;
};
export async function readPreview(db: PreviewDocumentReader, key: string): Promise<Data> {
  const metadata = business<Pick<Data, 'title'|'attached'>>(await db.get('metadata', 'root')) ?? {title:'', attached:[]};
  const candidate = business<CandidateSpec>(await db.get('candidates', key));
  const archived = business<CandidateSpec>(await db.get('archivedCandidates', key));
  return {...metadata, candidates:candidate ? [candidate] : [], archivedCandidates:archived ? [archived] : []};
}
function definition(candidate: CandidateSpec | undefined) {
  if (!candidate) return;
  const {status: _status, view: _view, id: _id, ...source} = candidate;
  return {title:candidate.title ?? candidate.key, revision:createHash('sha256').update(JSON.stringify(clean(source))).digest('hex')};
}
/** A temporary projection of one candidate; no whole-state mirror is persisted. */
export function mutatePreview<T>(ctx: PreviewWorkflowContext, key: string, update: (data: Data) => T, options?: {quiet?: boolean}): Promise<T> {
  return ctx.documents.mutate('candidate', {key}, async db => {
    const before = await readPreview(db, key), data = clean(before), result = update(data);
    for (const [collection, oldRows, newRows] of [
      ['candidates', before.candidates, data.candidates], ['archivedCandidates', before.archivedCandidates ?? [], data.archivedCandidates ?? []],
    ] as const) {
      for (const row of newRows) if (row.key !== key) throw Error('Candidate transaction cannot change another identity');
      const previous = oldRows[0], next = newRows[0];
      if (newRows.length > 1) throw Error('Candidate identity must be unique');
      if (!isDeepStrictEqual(previous, clean(next ?? null))) {
        if (next) await db.put(collection, key, candidateDocument(next));
        else if (previous) await db.delete(collection, key);
      }
    }
    const metadata = {title:data.title, attached:data.attached};
    if (!isDeepStrictEqual(metadata, {title:before.title, attached:before.attached})) await db.put('metadata', 'root', metadata);
    if (!options?.quiet) {
      const oldDefinition = definition(before.candidates[0]), nextDefinition = definition(data.candidates[0]);
      if (oldDefinition?.revision !== nextDefinition?.revision) {
        const changed = nextDefinition ?? oldDefinition!;
        await db.publish('candidates.changed', {key, ...changed, removed:!nextDefinition});
      }
    }
    return result;
  });
}
export async function* previewCandidates(ctx:PreviewWorkflowContext, archived=false): AsyncGenerator<CandidateSpec> {
  for await (const page of ctx.documents.scan(archived ? 'archivedCandidates' : 'candidates'))
    for (const row of page) yield business<CandidateSpec>(row)!;
}

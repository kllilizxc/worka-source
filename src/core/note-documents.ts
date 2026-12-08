import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { capabilityValidator } from '../runtime/capability-validation';
import type { CollectionScope } from '@dsh-workbench/runtime';
import type { JsonSchema } from '@dsh-workbench/runtime/internal';
import type { JsonValue, RecordCommitWrite, RecordSnapshot } from './types';
import type { RecordStorageCheck } from './record-storage';
import type { CoreStore } from './store';
import { RevisionConflictError } from './store-errors';
import { withRequestCaller } from './request-origin';

type ObjectValue = { [key: string]: JsonValue };
type Scalar = string | number | boolean | null;
export interface DocumentCollection { schema: JsonSchema; indexes?: readonly (readonly string[])[]; scope?: CollectionScope | 'data' }
export interface DocumentPageOptions {
  where?: Readonly<Record<string, Scalar>>;
  orderBy?: Readonly<Record<string, 'asc' | 'desc'>>;
  select?: readonly string[];
  cursor?: string;
}
export interface DocumentPage { items: ObjectValue[]; revision: string; next?: string }
export interface NoteDocumentIdentity {
  noteId: string; codeVersion: string; dataVersion: string;
  mode: 'query' | 'mutation'; invocationId?: string;
  collections: Readonly<Record<string, DocumentCollection>>;
  operation?: { name: string; input: JsonValue };
  checks?: readonly RecordStorageCheck[];
  /** Trusted request-boundary identity, carried across the worker RPC. */
  caller?: 'user';
}
export interface NoteDocumentBudget {
  pageRows: number; scanRows: number; readRows: number; readBytes: number;
  returnBytes: number; writeRows: number; writeBytes: number; indexEntries: number;
}
export const IMPORT_HOOK_BUDGET: Readonly<NoteDocumentBudget> = Object.freeze({
  pageRows: 100, scanRows: 10000, readRows: 10000, readBytes: 64 * 1024 * 1024,
  returnBytes: 8 * 1024 * 1024, writeRows: 10000, writeBytes: 64 * 1024 * 1024, indexEntries: 50000,
});
const DEFAULT_BUDGET: Readonly<NoteDocumentBudget> = Object.freeze({
  pageRows: 100, scanRows: 256, readRows: 2048, readBytes: 8 * 1024 * 1024,
  returnBytes: 2 * 1024 * 1024, writeRows: 256, writeBytes: 2 * 1024 * 1024, indexEntries: 2048,
});
interface StoredDocument { owner: string; collection: string; id: string; value: ObjectValue }
interface StoredIndex { owner: string; id: string }
interface ModelManifest { owner: string; dataVersion: string; collections: Readonly<Record<string, DocumentCollection>>; generation?: string; retired?: string[]; publishing?: { token: string; generation: string; previousRevision: string | null } }
export interface NoteMutationReceipt {
  kind: 'note-mutation-receipt'; noteId: string; codeVersion: string; dataVersion: string;
  invocationId: string; fingerprint: string; output: JsonValue;
}
interface Change { collection: string; id: string; before: RecordSnapshot<StoredDocument> | undefined; value: ObjectValue | null }
interface Candidate { key: string; id: string; value?: ObjectValue }
interface Cursor { v: 1; scope: string; revision: string; after: string }
export class NoteDocumentError extends Error {
  constructor(readonly code: 'document-budget' | 'index-required' | 'document-cursor' | 'document-model', message: string) { super(message); this.name = 'NoteDocumentError'; }
}
export interface NoteDocumentPublication {
  writes: readonly RecordCommitWrite[]; checks: readonly RecordStorageCheck[];
  assertCurrent(): Promise<void>; complete(): Promise<void>; abort(): Promise<void>;
}
/** Owns no database or persistent cache: every commit uses CoreStore's existing SQLite writer. */
export class NoteDocuments {
  readonly budget: Readonly<NoteDocumentBudget>;
  constructor(readonly core: Pick<CoreStore, 'checkRecords' | 'commitRecords' | 'dependencies' | 'queryRecords' | 'readRecord'>, budget: Partial<NoteDocumentBudget> = {}) {
    this.budget = Object.freeze({ ...DEFAULT_BUDGET, ...budget });
    for (const value of Object.values(this.budget)) if (!Number.isSafeInteger(value) || value < 1) throw new TypeError('Invalid document budget');
  }
  /** Version of committed business data, without reading documents or keeping another clock. */
  async readVersion(noteId: string): Promise<{ revision: string; updatedAt: number }> {
    const manifest = await this.core.readRecord<ModelManifest>('note_db', `${noteId}/$documents/model`);
    if (!manifest) return { revision: '0', updatedAt: 0 };
    const prefix = documentPrefix(noteId, manifest.value.generation ?? manifest.value.dataVersion);
    const checks: RecordStorageCheck[] = [{ table: 'note_db', key: manifest.key, expectedRevision: manifest.revision }];
    let updatedAt = manifest.updatedAt;
    for (const collection of Object.keys(manifest.value.collections).sort()) {
      const key = `${prefix}${textKey(collection)}/g`, row = await this.core.readRecord('note_db', key);
      checks.push({ table: 'note_db', key, expectedRevision: row?.revision ?? null });
      updatedAt = Math.max(updatedAt, row?.updatedAt ?? 0);
    }
    // One fence rejects a mixture of generations from concurrent writes/publication.
    await this.core.checkRecords(checks);
    return { revision: hash(checks), updatedAt };
  }
  /** Bounded copy for candidate validation; the destination is an isolated SQLite store. */
  async copyNoteTo(destination: NoteDocuments, noteId: string): Promise<readonly RecordStorageCheck[]> {
    const manifest = await this.core.readRecord<ModelManifest>('note_db', `${noteId}/$documents/model`);
    const checks: RecordStorageCheck[] = [{ table: 'note_db', key: `${noteId}/$documents/model`, expectedRevision: manifest?.revision ?? null }];
    if (!manifest) return checks;
    if (manifest.value.publishing) throw new NoteDocumentError('document-model', 'Collection publication is in progress');
    const prefix = documentPrefix(noteId, manifest.value.generation ?? manifest.value.dataVersion);
    for (const collection of Object.keys(manifest.value.collections)) {
      const key = `${prefix}${textKey(collection)}/g`, row = await this.core.readRecord('note_db', key);
      checks.push({ table: 'note_db', key, expectedRevision: row?.revision ?? null });
    }
    for await (const page of this.pages(prefix)) await destination.core.commitRecords(page.map(row => ({ table: 'note_db', key: row.key, expectedRevision: null, value: row.value })));
    await destination.core.commitRecords([{ table: 'note_db', key: manifest.key, expectedRevision: null, value: manifest.value }]);
    await this.core.checkRecords(checks);
    return checks;
  }
  /** A publisher may replace the copied manifest only with its explicit write lock. */
  async checkCopiedSource(checks: readonly RecordStorageCheck[]): Promise<void> {
    const rebound: RecordStorageCheck[] = [];
    for (const check of checks) {
      if (check.table === 'note_db' && check.key.endsWith('/$documents/model')) {
        const current = await this.core.readRecord<ModelManifest>('note_db', check.key);
        if (current?.value.publishing?.previousRevision === check.expectedRevision) { rebound.push({ ...check, expectedRevision: current.revision }); continue; }
      }
      rebound.push(check);
    }
    await this.core.checkRecords(rebound);
  }
  /** Candidate-only schema binding. Live publication always validates every row before switching. */
  async bindCandidateModel(noteId: string, dataVersion: string, collections: Readonly<Record<string, DocumentCollection>>): Promise<void> {
    const key = `${noteId}/$documents/model`, current = await this.core.readRecord<ModelManifest>('note_db', key);
    if (current?.value.publishing) throw new NoteDocumentError('document-model', 'Candidate is already publishing');
    if (current && current.value.dataVersion !== dataVersion) throw new NoteDocumentError('document-model', 'Stored data version does not match the published model');
    const generation = current?.value.generation ?? current?.value.dataVersion ?? dataVersion;
    if (current) for (const collection of Object.keys(current.value.collections)) {
      if (!collections[collection] && current.value.collections[collection]?.scope !== 'cache' && (await this.core.queryRecords('note_db', { prefix: `${documentPrefix(noteId, generation)}${textKey(collection)}/r/`, limit: 1, indexedOnly: true })).rows.length)
        throw new NoteDocumentError('document-model', 'Cannot remove a populated collection');
    }
    const candidateCollections = Object.fromEntries(Object.entries(collections).map(([name, definition]) => [name, { schema: definition.schema, ...(definition.scope ? { scope: definition.scope } : {}) }]));
    // Clear derived index entries and retired cache collections before validating the candidate model.
    if (current) for (const collection of Object.keys(current.value.collections)) {
      if (!collections[collection] && current.value.collections[collection]?.scope === 'cache') await this.removePrefix(`${documentPrefix(noteId, generation)}${textKey(collection)}/`);
      else await this.removePrefix(`${documentPrefix(noteId, generation)}${textKey(collection)}/i/`);
    }
    await this.core.commitRecords([{ table: 'note_db', key, expectedRevision: current?.revision ?? null,
      value: { owner: noteId, dataVersion, generation, collections: candidateCollections } satisfies ModelManifest }]);
  }
  async validateRows(noteId: string): Promise<void> {
    const manifest = await this.core.readRecord<ModelManifest>('note_db', `${noteId}/$documents/model`);
    if (!manifest) return;
    for (const [collection, definition] of Object.entries(manifest.value.collections)) {
      const validate = capabilityValidator(definition.schema);
      for await (const page of this.pages(`${documentPrefix(noteId, manifest.value.generation ?? manifest.value.dataVersion)}${textKey(collection)}/r/`))
        for (const row of page) if (!validate((row.value as StoredDocument).value)) throw new TypeError(`${collection} document does not match the candidate model`);
    }
  }
  /** Stage a fully validated generation, then let the caller switch it with code/config atomically. */
  async preparePublication(input: { noteId: string; dataVersion: string; collections: Readonly<Record<string, DocumentCollection>>; source?: NoteDocuments; signal?: AbortSignal; checks?: readonly RecordStorageCheck[] }): Promise<NoteDocumentPublication> {
    const { noteId, dataVersion, collections, signal } = input;
    name(noteId, 'note ID'); name(dataVersion, 'data version');
    const key = `${noteId}/$documents/model`, previous = await this.core.readRecord<ModelManifest>('note_db', key);
    if (previous?.value.publishing) throw new NoteDocumentError('document-model', 'A collection publication must finish or be explicitly recovered first');
    const source = input.source ?? this;
    const from = source === this ? previous : await source.core.readRecord<ModelManifest>('note_db', key);
    const oldPrefix = previous ? documentPrefix(noteId, previous.value.generation ?? previous.value.dataVersion) : undefined;
    const sourcePrefix = from ? documentPrefix(noteId, from.value.generation ?? from.value.dataVersion) : undefined;
    const sourceGenerations = new Map<string, unknown>();
    const sourceChecks: RecordStorageCheck[] = [{ table: 'note_db', key, expectedRevision: from?.revision ?? null }];
    let unchanged = !!previous && previous.value.dataVersion === dataVersion && isDeepStrictEqual(previous.value.collections, collections);
    for (const collection of Object.keys(from?.value.collections ?? {})) {
      const generationKey = `${sourcePrefix}${textKey(collection)}/g`, generation = await source.core.readRecord('note_db', generationKey);
      sourceChecks.push({ table: 'note_db', key: generationKey, expectedRevision: generation?.revision ?? null });
      if (generation) sourceGenerations.set(collection, generation.value);
      if (source !== this && unchanged) {
        const original = await this.core.readRecord('note_db', `${oldPrefix}${textKey(collection)}/g`);
        if (!isDeepStrictEqual(generation?.value, original?.value)) unchanged = false;
      }
      if (!collections[collection] && from?.value.collections[collection]?.scope !== 'cache') {
        const present = await source.core.queryRecords('note_db', { prefix: `${sourcePrefix}${textKey(collection)}/r/`, limit: 1, indexedOnly: true });
        if (present.rows.length) throw new NoteDocumentError('document-model', 'Cannot remove a populated collection');
      }
    }
    if (unchanged) {
      const checks = combineChecks([...(input.checks ?? []), { table: 'note_db', key, expectedRevision: previous!.revision }]);
      return { writes: [], checks, assertCurrent: () => this.core.checkRecords(checks), complete: () => this.cleanupRetired(noteId), abort: async () => {} };
    }
    const generation = randomUUID(), token = randomUUID(), targetPrefix = documentPrefix(noteId, generation);
    const active: ModelManifest = previous?.value ?? { owner: noteId, dataVersion, collections, generation: `empty-${token}` };
    await this.core.commitRecords([{ table: 'note_db', key, expectedRevision: previous?.revision ?? null, value: { ...active, publishing: { token, generation, previousRevision: previous?.revision ?? null } } }], { checks: input.checks });
    const lock = (await this.core.readRecord<ModelManifest>('note_db', key))!;
    let finished = false;
    const abort = async () => {
      if (finished) return;
      const current = await this.core.readRecord<ModelManifest>('note_db', key);
      if (current?.value.generation === generation && !current.value.publishing) { finished = true; return; }
      if (current?.value.publishing?.token === token) await this.core.commitRecords([{ table: 'note_db', key, expectedRevision: current.revision, ...(previous ? { value: previous.value } : { delete: true as const }) }]);
      await this.removePrefix(targetPrefix); finished = true;
    };
    try {
      for (const [collection, definition] of Object.entries(collections)) {
        signal?.throwIfAborted();
        const validate = capabilityValidator(definition.schema);
        let batch: RecordCommitWrite[] = [], batchBytes = 0;
        const flush = async () => { if (batch.length) { await this.core.commitRecords(batch, { checks: [{ table: 'note_db', key, expectedRevision: lock.revision }] }); batch = []; batchBytes = 0; } };
        if (from?.value.collections[collection]) for await (const page of source.pages(`${sourcePrefix}${textKey(collection)}/r/`)) for (const row of page) {
          signal?.throwIfAborted(); const document = row.value as StoredDocument;
          if (!validate(document.value)) throw new TypeError(`Existing ${collection} document does not match the candidate model`);
          const rows: RecordCommitWrite[] = [{ table: 'note_db', key: `${targetPrefix}${textKey(collection)}/r/${textKey(document.id)}`, expectedRevision: null, value: document }];
          for (const fields of definition.indexes ?? []) rows.push({ table: 'note_db', key: `${targetPrefix}${textKey(collection)}/i/${hash(fields)}/${fields.map(field => scalarKey(document.value[field])).join('')}${textKey(document.id)}`, expectedRevision: null, value: { owner: noteId, id: document.id } });
          const size = rows.reduce((total, write) => total + bytes(write), 0);
          if (size > this.budget.writeBytes) throw new NoteDocumentError('document-budget', 'A document and its indexes exceed the publication batch budget');
          if (batch.length + rows.length > this.budget.writeRows || batchBytes + size > this.budget.writeBytes) await flush();
          batch.push(...rows); batchBytes += size;
        }
        await flush();
        await this.core.commitRecords([{ table: 'note_db', key: `${targetPrefix}${textKey(collection)}/g`, expectedRevision: null, value: sourceGenerations.get(collection) ?? { owner: noteId, token: randomUUID() } }], { checks: [{ table: 'note_db', key, expectedRevision: lock.revision }] });
      }
      // The live lock replaced the source manifest, while its collection fences
      // remain unchanged. A candidate source stays independent until adoption.
      await source.core.checkRecords(sourceChecks.map(check => source === this && check.key === key ? { ...check, expectedRevision: lock.revision } : check));
      const checks = combineChecks([...(input.checks ?? []).map(check => check.table === 'note_db' && check.key === key && check.expectedRevision === (previous?.revision ?? null) ? { ...check, expectedRevision: lock.revision } : check), { table: 'note_db', key, expectedRevision: lock.revision }]);
      return {
        writes: [{ table: 'note_db', key, expectedRevision: lock.revision, value: { owner: noteId, dataVersion, collections, generation, retired: [...previous?.value.retired ?? [], ...(previous ? [previous.value.generation ?? previous.value.dataVersion] : [])] } satisfies ModelManifest }], checks,
        assertCurrent: () => this.core.checkRecords(checks),
        complete: async () => { if (finished) return; const active = await this.core.readRecord<ModelManifest>('note_db', key); if (active?.value.generation !== generation || active.value.publishing) throw new Error('Publication has not committed'); finished = true; await this.cleanupRetired(noteId); },
        abort,
      };
    } catch (error) { await abort(); throw error; }
  }
  /** Startup-only recovery, after all authored workers have stopped. Never steal a live publisher's lock. */
  async recoverPublication(noteId: string): Promise<void> {
    const key = `${noteId}/$documents/model`, manifest = await this.core.readRecord<ModelManifest>('note_db', key);
    if (!manifest?.value.publishing) { await this.cleanupRetired(noteId); return; }
    const { publishing, ...value } = manifest.value;
    await this.core.commitRecords([{ table: 'note_db', key, expectedRevision: manifest.revision, value }]);
    await this.removePrefix(documentPrefix(noteId, publishing.generation));
    await this.cleanupRetired(noteId);
  }
  private async cleanupRetired(noteId: string): Promise<void> {
    const key = `${noteId}/$documents/model`, current = await this.core.readRecord<ModelManifest>('note_db', key);
    if (!current?.value.retired?.length || current.value.publishing) return;
    for (const generation of current.value.retired) if (generation !== (current.value.generation ?? current.value.dataVersion)) await this.removePrefix(documentPrefix(noteId, generation));
    const { retired: _retired, ...value } = current.value;
    await this.core.commitRecords([{ table: 'note_db', key, expectedRevision: current.revision, value }]);
  }
  private async *pages(prefix: string, keyDirection: 'asc' | 'desc' = 'asc'): AsyncGenerator<readonly RecordSnapshot[]> {
    let after: string | undefined;
    do {
      const page = await this.core.queryRecords('note_db', { prefix, after, keyDirection, indexedOnly: true, limit: 64, maxBytes: 2 * 1024 * 1024 });
      if (page.rows.length) yield page.rows;
      if (!page.nextCursor) return;
      after = page.rows.at(-1)!.key;
    } while (true);
  }
  private async removePrefix(prefix: string): Promise<void> {
    for await (const page of this.pages(prefix)) await this.core.commitRecords(page.map(row => ({ table: 'note_db', key: row.key, expectedRevision: row.revision, delete: true })));
  }
  /** Host reconciliation stream: bounded pages, deliberately not a cross-page snapshot.
   * Ordinary query/mutation sessions remain the only author-visible read path. */
  async *scanObserved(noteId: string, collection: string, orderBy?: Readonly<Record<string, 'asc' | 'desc'>>): AsyncGenerator<ObjectValue[]> {
    const key = `${noteId}/$documents/model`, manifest = await this.core.readRecord<ModelManifest>('note_db', key);
    if (!manifest) return;
    const definition = manifest.value.collections[collection];
    if (!definition) throw new NoteDocumentError('document-model', 'Unknown collection');
    const base = `${documentPrefix(noteId, manifest.value.generation ?? manifest.value.dataVersion)}${textKey(collection)}/`;
    const order = orderBy ? Object.entries(orderBy) : [];
    if (order.length > 1 || order[0] && (!['asc', 'desc'].includes(order[0][1]) || !definition.indexes?.some(fields => fields.length === 1 && fields[0] === order[0]![0]))) throw new NoteDocumentError('index-required', 'Observed ordering requires its declared single-field index');
    const prefix = order[0] ? `${base}i/${hash([order[0][0]])}/` : `${base}r/`;
    const fence = () => this.core.checkRecords([{table:'note_db', key, expectedRevision:manifest.revision}]);
    for await (const page of this.pages(prefix, order[0]?.[1])) {
      let batch: ObjectValue[] = [], batchBytes = 0;
      for (const entry of page) {
        const row = order[0] ? await this.core.readRecord<StoredDocument>('note_db', `${base}r/${textKey((entry.value as StoredIndex).id)}`) : entry as RecordSnapshot<StoredDocument>;
        if (!row) continue;
        const size = bytes(row.value);
        if (size > this.budget.readBytes) throw new NoteDocumentError('document-budget', 'Observed document exceeds the read budget');
        if (batch.length && batchBytes + size > Math.min(this.budget.readBytes, 2 * 1024 * 1024)) {await fence(); yield batch; batch = []; batchBytes = 0;}
        batch.push({...row.value.value, id:row.value.id}); batchBytes += size;
      }
      await fence(); if (batch.length) yield batch;
    }
  }

  async begin(identity: NoteDocumentIdentity, budgetOverride?: Readonly<NoteDocumentBudget>): Promise<NoteDocumentSession> {
    const session = new NoteDocumentSession(this, identity, budgetOverride);
    await session.initialize();
    return session;
  }

  /** Export committed note-owned (`content`) documents while excluding `cache` and `derived` collections. */
  async exportContentDocuments(
    noteId: string,
    collectionContracts?: Readonly<Record<string, { scope?: 'content' | 'cache' | 'derived' }>>,
  ): Promise<Record<string, Record<string, JsonValue>> | undefined> {
    const manifest = await this.core.readRecord<ModelManifest>('note_db', `${noteId}/$documents/model`);
    if (!manifest || manifest.value.publishing) return undefined;
    const prefix = documentPrefix(noteId, manifest.value.generation ?? manifest.value.dataVersion);
    const out: Record<string, Record<string, JsonValue>> = {};
    for (const collection of Object.keys(manifest.value.collections).sort()) {
      const scope = collectionContracts?.[collection]?.scope;
      if (scope === 'cache' || scope === 'derived') continue;
      const docs: Record<string, JsonValue> = {};
      for await (const page of this.pages(`${prefix}${textKey(collection)}/r/`)) {
        for (const entry of page) {
          const doc = entry.value as StoredDocument;
          docs[doc.id] = structuredClone(doc.value);
        }
      }
      if (Object.keys(docs).length > 0) out[collection] = docs;
    }
    return Object.keys(out).length > 0 ? out : undefined;
  }

  /** Seed portable `initialDocuments` into an activated note in bounded batches with full schema and index validation. */
  async seedDocuments(
    noteId: string,
    codeVersion: string,
    dataVersion: string,
    collections: Readonly<Record<string, DocumentCollection>>,
    documents: Readonly<Record<string, Readonly<Record<string, JsonValue>>>>,
    signal?: AbortSignal,
  ): Promise<void> {
    const entries: Array<{ collection: string; id: string; value: ObjectValue }> = [];
    for (const [collection, rows] of Object.entries(documents)) {
      if (!Object.hasOwn(collections, collection) || !rows || typeof rows !== 'object' || Array.isArray(rows)) continue;
      for (const [docId, value] of Object.entries(rows)) {
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError(`Invalid initialDocument in ${collection}/${docId}`);
        entries.push({ collection, id: docId, value: value as ObjectValue });
      }
    }
    if (!entries.length) return;
    const batches: Array<Array<{ collection: string; id: string; value: ObjectValue }>> = [];
    let currentBatch: Array<{ collection: string; id: string; value: ObjectValue }> = [];
    let currentBytes = 0;
    const maxBatchRows = 60;
    const maxBatchBytes = 1024 * 1024;
    for (const entry of entries) {
      const entryBytes = bytes(entry.value);
      if (currentBatch.length > 0 && (currentBatch.length >= maxBatchRows || currentBytes + entryBytes > maxBatchBytes)) {
        batches.push(currentBatch);
        currentBatch = [];
        currentBytes = 0;
      }
      currentBatch.push(entry);
      currentBytes += entryBytes;
    }
    if (currentBatch.length > 0) batches.push(currentBatch);

    for (const [batchIndex, slice] of batches.entries()) {
      signal?.throwIfAborted();
      const session = await this.begin({
        noteId,
        codeVersion,
        dataVersion,
        mode: 'mutation',
        invocationId: `seed:${randomUUID()}`,
        operation: { name: '$seedInitialDocuments', input: batchIndex },
        collections,
      });
      try {
        for (const item of slice) await session.put(item.collection, item.id, item.value);
        await session.commit(null);
      } catch (error) {
        session.discard();
        throw error;
      }
    }
  }
}

/** A bounded optimistic transaction spanning worker RPCs. Completion is the read linearization point. */
export class NoteDocumentSession {
  private readonly reads = new Map<string, RecordSnapshot | undefined>();
  private readonly checks = new Map<string, RecordStorageCheck>();
  private readonly staged = new Map<string, RecordCommitWrite>();
  private readonly changes = new Map<string, Change>();
  private readonly validators = new Map<string, ReturnType<typeof capabilityValidator>>();
  private readonly generations = new Map<string, RecordSnapshot | undefined>();
  private readonly identity: NoteDocumentIdentity;
  private prefix: string;
  private readonly manifestKey: string;
  private readonly receiptKey: string;
  private manifest?: RecordSnapshot<ModelManifest>;
  private serial: Promise<unknown> = Promise.resolve();
  private failed: unknown;
  private closed = false;
  private localRevision = 0;
  private usedRows = 0;
  private usedBytes = 0;
  private returnedBytes = 0;
  private changedBytes = 0;
  replayed = false;
  replayOutput: JsonValue | undefined;
  constructor(private readonly owner: NoteDocuments, identity: NoteDocumentIdentity, private readonly budget: Readonly<NoteDocumentBudget> = owner.budget) {
    for (const value of [identity.noteId, identity.codeVersion, identity.dataVersion]) name(value, 'identity');
    if (!['query', 'mutation'].includes(identity.mode)) throw new TypeError('Invalid document execution kind');
    if (identity.mode === 'mutation') { name(identity.invocationId, 'invocation ID'); name(identity.operation?.name, 'operation name'); }
    this.identity = structuredClone(identity);
    const collections = this.identity.collections;
    if (!collections || typeof collections !== 'object' || Array.isArray(collections) || Object.keys(collections).length > 64) throw new TypeError('Invalid collections');
    for (const [collection, definition] of Object.entries(collections)) {
      name(collection, 'collection');
      const indexes = definition.indexes ?? [];
      if (!Array.isArray(indexes) || indexes.length > 16) throw new TypeError('A collection supports at most sixteen indexes');
      const known = new Set<string>();
      for (const fields of indexes) {
        if (!Array.isArray(fields) || !fields.length || fields.length > 8 || new Set(fields).size !== fields.length) throw new TypeError('Invalid collection index');
        fields.forEach(field); const signature = stable(fields);
        if (known.has(signature)) throw new TypeError('Duplicate collection index'); known.add(signature);
      }
      this.validators.set(collection, capabilityValidator(definition.schema));
    }
    this.prefix = `${identity.noteId}/$documents/${textKey(identity.dataVersion)}/`;
    this.manifestKey = `${identity.noteId}/$documents/model`;
    this.receiptKey = `note-mutation/${hash([identity.noteId, identity.codeVersion, identity.invocationId])}`;
    for (const check of identity.checks ?? []) this.check(check);
  }
  async initialize(): Promise<void> {
    this.manifest = await this.readInternal<ModelManifest>('note_db', this.manifestKey);
    if (this.manifest && (this.manifest.value.dataVersion !== this.identity.dataVersion || !sameSchemas(this.manifest.value.collections, this.identity.collections)))
      throw new NoteDocumentError('document-model', 'Collection model does not match the published contract; validate the current model before executing');
    if (this.manifest) this.prefix = documentPrefix(this.identity.noteId, this.manifest.value.generation ?? this.manifest.value.dataVersion);
    if (this.identity.mode === 'mutation') {
      if (this.manifest?.value.publishing) throw new NoteDocumentError('document-model', 'Collection publication is in progress; retry after it completes');
      const receipt = await this.readInternal<NoteMutationReceipt>('records', this.receiptKey, false);
      if (receipt) {
        if (receipt.value.fingerprint !== hash(this.identity.operation)) throw new TypeError('Invocation ID was reused for another operation or input');
        if (receipt.value.dataVersion !== this.identity.dataVersion) throw new NoteDocumentError('document-model', 'Mutation receipt belongs to another data version');
        this.replayed = true; this.replayOutput = structuredClone(receipt.value.output);
      }
    }
  }
  private run<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.serial.then(async () => {
      if (this.closed) throw new Error('Document session is closed');
      if (this.failed) throw this.failed;
      return operation();
    });
    this.serial = next.catch(error => { this.failed = error; });
    return next;
  }
  private writable() {
    if (this.identity.mode !== 'mutation') throw new Error('Queries cannot write collections');
    if (this.replayed) throw new Error('A completed invocation cannot run again');
  }
  private collection(collection: string) {
    if (!Object.hasOwn(this.identity.collections, collection)) throw new TypeError(`Unknown collection: ${collection}`);
    return this.manifest?.value.collections[collection] ?? this.identity.collections[collection]!;
  }
  private base(collection: string) { this.collection(collection); return `${this.prefix}${textKey(collection)}/`; }
  private rowKey(collection: string, id: string) { name(id, 'document ID'); return `${this.base(collection)}r/${textKey(id)}`; }
  private generationKey(collection: string) { return `${this.base(collection)}g`; }
  private indexPrefix(collection: string, fields: readonly string[]) { return `${this.base(collection)}i/${hash(fields)}/`; }
  private check(check: RecordStorageCheck) {
    const key = location(check.table, check.key), prior = this.checks.get(key);
    if (prior && prior.expectedRevision !== check.expectedRevision) throw new RevisionConflictError(check.table, check.key, prior.expectedRevision, undefined);
    this.checks.set(key, check);
  }
  private charge(value: unknown) {
    this.usedRows++; this.usedBytes += bytes(value);
    if (this.usedRows > this.budget.readRows || this.usedBytes > this.budget.readBytes) throw new NoteDocumentError('document-budget', 'Invocation read budget exceeded');
  }
  private retain<T>(snapshot: RecordSnapshot<T> | undefined, table: string, key: string): RecordSnapshot<T> | undefined {
    this.check({ table, key, expectedRevision: snapshot?.revision ?? null });
    const locator = location(table, key);
    if (!this.reads.has(locator)) { this.charge(snapshot?.value ?? null); this.reads.set(locator, snapshot); }
    return this.reads.get(locator) as RecordSnapshot<T> | undefined;
  }
  private async readInternal<T>(table: string, key: string, tracked = true): Promise<RecordSnapshot<T> | undefined> {
    const locator = location(table, key);
    if (tracked) this.owner.core.dependencies.record(table, key);
    if (!this.reads.has(locator)) {
      const read = () => this.owner.core.readRecord<T>(table, key);
      this.retain(await (tracked ? read() : this.owner.core.dependencies.untracked(read)), table, key);
    }
    return this.reads.get(locator) as RecordSnapshot<T> | undefined;
  }
  /** Host only: configuration, authorization and outbox reads share the business read set. */
  readRecord<T = unknown>(table: string, key: string): Promise<RecordSnapshot<T> | undefined> {
    return this.run(async () => {
      const base = await this.readInternal<T>(table, key), pending = this.staged.get(location(table, key));
      if (!pending) return base;
      if (pending.delete) return undefined;
      return { table, key, revision: base?.revision ?? '0', createdAt: base?.createdAt ?? 0, updatedAt: base?.updatedAt ?? 0, value: structuredClone(pending.value) as T };
    });
  }
  /** Host only: durable tasks/events/config join this transaction, never a second writer. */
  stageRecords(writes: readonly RecordCommitWrite[], checks: readonly RecordStorageCheck[] = []): void {
    if (this.closed) throw new Error('Document session is closed'); this.writable();
    for (const check of checks) this.check(check);
    for (const write of writes) {
      if (write.table === 'note_db' && write.key.startsWith(`${this.identity.noteId}/$documents/`) || write.table === 'records' && write.key.startsWith('note-mutation/')) throw new TypeError('Document storage keys are reserved');
      const expectedRevision = write.expectedRevision === null ? null : String(write.expectedRevision);
      this.check({ table: write.table, key: write.key, expectedRevision });
      this.staged.set(location(write.table, write.key), structuredClone({ ...write, expectedRevision }));
    }
    this.checkWrites([...this.staged.values()]);
  }
  private async generation(collection: string) {
    if (!this.generations.has(collection)) this.generations.set(collection, await this.readInternal('note_db', this.generationKey(collection), false));
    return this.generations.get(collection);
  }
  private async document(collection: string, id: string): Promise<ObjectValue | null> {
    await this.generation(collection);
    const pending = this.changes.get(this.rowKey(collection, id));
    if (pending) return pending.value === null ? null : structuredClone(pending.value);
    return (await this.readInternal<StoredDocument>('note_db', this.rowKey(collection, id)))?.value.value ?? null;
  }
  get(collection: string, id: string): Promise<ObjectValue | null> {
    return this.run(async () => { const value = await this.document(collection, id); return value === null ? null : this.returnValue({ ...value, id }); });
  }
  insert(collection: string, value: ObjectValue): Promise<string> {
    return this.run(async () => { const id = randomUUID(); await this.set(collection, id, value); return id; });
  }
  put(collection: string, id: string, value: ObjectValue): Promise<void> { return this.run(() => this.set(collection, id, value)); }
  patch(collection: string, id: string, patch: ObjectValue): Promise<void> {
    return this.run(async () => {
      object(patch); const current = await this.document(collection, id);
      if (current === null) throw new Error('Cannot patch a missing document');
      await this.set(collection, id, { ...current, ...patch });
    });
  }
  delete(collection: string, id: string): Promise<void> { return this.run(() => this.set(collection, id, null)); }
  private async set(collection: string, id: string, value: ObjectValue | null): Promise<void> {
    this.writable(); this.collection(collection);
    if (value !== null) {
      object(value);
      if (Object.hasOwn(value, 'id')) {
        if (value.id !== id) throw new TypeError('Document id does not match the write target');
        const { id: _id, ...business } = value;
        value = business;
      }
      const validate = this.validators.get(collection)!;
      if (!validate(value)) throw new TypeError(`Invalid ${collection} document: ${validate.errors?.[0]?.message ?? 'schema validation failed'}`);
      if (bytes(value) > this.budget.writeBytes) throw new NoteDocumentError('document-budget', 'Document exceeds write byte budget');
    }
    await this.generation(collection);
    const key = this.rowKey(collection, id);
    const before = await this.readInternal<StoredDocument>('note_db', key);
    const pending = this.changes.get(key);
    const previous = pending ? pending.value : before?.value.value ?? null;
    if (pending) this.changedBytes -= bytes(pending.value);
    if (isDeepStrictEqual(value, before?.value.value ?? null)) this.changes.delete(key);
    else { this.changes.set(key, { collection, id, before, value: structuredClone(value) }); this.changedBytes += bytes(value); }
    if (!isDeepStrictEqual(value, previous)) this.localRevision++;
    if (this.changes.size > this.budget.writeRows || this.changedBytes > this.budget.writeBytes)
      throw new NoteDocumentError('document-budget', 'Invocation write budget exceeded');
  }
  page(collection: string, options: DocumentPageOptions = {}): Promise<DocumentPage> { return this.run(() => this.readPage(collection, options)); }
  count(collection: string, options: Pick<DocumentPageOptions, 'where'> = {}): Promise<number> {
    return this.run(async () => {
      let cursor: string | undefined, count = 0;
      do {
        const page = await this.readPage(collection, { where: options.where, select: [], ...(cursor ? { cursor } : {}) });
        count += page.items.length;
        cursor = page.next;
      } while (cursor);
      return count;
    });
  }
  private async readPage(collection: string, options: DocumentPageOptions): Promise<DocumentPage> {
    const definition = this.collection(collection);
    const where = options.where ?? {}, orders = Object.entries(options.orderBy ?? {});
    if (!where || typeof where !== 'object' || Array.isArray(where) || Object.keys(where).length > 16 || orders.length > 1) throw new TypeError('Invalid collection query');
    for (const [key, value] of Object.entries(where)) { field(key); scalarKey(value); }
    for (const [key, direction] of orders) { field(key); if (!['asc', 'desc'].includes(direction)) throw new TypeError('Invalid collection ordering'); }
    if (options.select !== undefined && (!Array.isArray(options.select) || options.select.length > 64)) throw new TypeError('Invalid projection');
    options.select?.forEach(field);
    const generation = await this.generation(collection), revision = `${hash(this.prefix)}:${generation?.revision ?? '0'}:${this.localRevision}`;
    const scope = hash([this.identity.noteId, this.identity.dataVersion, collection, where, options.orderBy ?? {}, options.select ?? null]);
    let after: string | undefined;
    if (options.cursor !== undefined) {
      let cursor: Cursor;
      try { if (options.cursor.length > 16384) throw new Error(); cursor = JSON.parse(Buffer.from(options.cursor, 'base64url').toString('utf8')) as Cursor; } catch { throw new NoteDocumentError('document-cursor', 'Invalid collection cursor'); }
      if (cursor.v !== 1 || cursor.scope !== scope || cursor.revision !== revision || typeof cursor.after !== 'string') throw new NoteDocumentError('document-cursor', 'Collection cursor is stale or belongs to another query');
      after = cursor.after;
    }
    // System identity equality is a primary-key lookup, including projection;
    // it must never scan earlier rows or transfer an unselected report to a worker.
    if (Object.hasOwn(where, 'id')) {
      if (options.cursor !== undefined) throw new NoteDocumentError('document-cursor', 'A single-document lookup has no continuation');
      const {id, ...filters} = where;
      const value = typeof id === 'string' ? await this.document(collection, id) : null;
      return {items:value !== null && matches(value, filters) ? [this.returnValue(project(id as string, value, options.select))] : [], revision};
    }
    const order = orders[0], direction = order?.[1] ?? 'asc';
    // An index's remaining suffix must be exactly the sort field and system id.
    // Otherwise it cannot produce a globally correct stable page.
    const index = (definition.indexes ?? []).filter(fields => order
      ? fields.at(-1) === order[0] && fields.slice(0, -1).every(key => Object.hasOwn(where, key))
      : fields.every(key => Object.hasOwn(where, key))).sort((a, b) => b.length - a.length)[0];
    if (order && !index) return this.sortedScan(collection, options, where, order, revision, scope, after);
    const prefix = index ? this.indexPrefix(collection, index) + index.slice(0, order ? -1 : undefined).map(key => scalarKey(where[key])).join('') : `${this.base(collection)}r/`;
    this.owner.core.dependencies.prefix('note_db', prefix);
    const candidateKey = (id: string, value: ObjectValue) => index ? this.indexPrefix(collection, index) + index.map(key => scalarKey(value[key])).join('') + textKey(id) : this.rowKey(collection, id);
    const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0) * (direction === 'asc' ? 1 : -1);
    const pending = [...this.changes.values()].filter(change => change.collection === collection && change.value !== null)
      .map(change => ({ key: candidateKey(change.id, change.value!), id: change.id, value: change.value! }))
      .filter(candidate => candidate.key.startsWith(prefix) && (after === undefined || compare(candidate.key, after) > 0)).sort((a, b) => compare(a.key, b.key));
    const iterator = this.candidates(collection, prefix, direction, after, !!index)[Symbol.asyncIterator]();
    let head = await iterator.next(), pendingIndex = 0, consumed = 0, last = after;
    const items: ObjectValue[] = [];
    while ((!head.done || pendingIndex < pending.length) && consumed < this.budget.scanRows && items.length < this.budget.pageRows) {
      if (head.done && head.value) break; // The bounded base scan has an unseen suffix.
      const overlay = pending[pendingIndex];
      let candidate: Candidate;
      if (overlay && (head.done || compare(overlay.key, head.value.key) <= 0)) {
        candidate = overlay; pendingIndex++;
        if (!head.done && candidate.key === head.value.key) head = await iterator.next();
      } else { candidate = head.value as Candidate; head = await iterator.next(); }
      consumed++; last = candidate.key;
      if (candidate.value === undefined && this.changes.has(this.rowKey(collection, candidate.id))) continue;
      const value = candidate.value ?? await this.document(collection, candidate.id);
      if (value === null || !matches(value, where)) continue;
      items.push(this.returnValue(project(candidate.id, value, options.select)));
    }
    const more = !head.done || head.value || pendingIndex < pending.length;
    await iterator.return?.(false);
    return { items, revision, ...(more && last !== undefined ? { next: encodeCursor({ v: 1, scope, revision, after: last }) } : {}) };
  }
  private async *candidates(collection: string, prefix: string, direction: 'asc' | 'desc', after: string | undefined, indexed: boolean): AsyncGenerator<Candidate, boolean> {
    let cursor = after, remaining = this.budget.scanRows;
    while (true) {
      const page = await this.owner.core.dependencies.untracked(() => this.owner.core.queryRecords<StoredDocument | StoredIndex>('note_db', { prefix, after: cursor, keyDirection: direction, limit: Math.min(32, remaining), indexedOnly: true, maxBytes: Math.min(this.budget.readBytes, 4 * 1024 * 1024) }));
      for (const snapshot of page.rows) {
        if (this.reads.has(location('note_db', snapshot.key))) this.charge(snapshot.value);
        this.retain(snapshot, 'note_db', snapshot.key);
        const stored = snapshot.value;
        // Derived index dependencies are the selected range; returned and scanned
        // documents add exact row dependencies, including nonmatching candidates.
        if (!indexed) this.owner.core.dependencies.record('note_db', snapshot.key);
        remaining--;
        yield { key: snapshot.key, id: stored.id, ...(!indexed ? { value: (stored as StoredDocument).value } : {}) };
      }
      if (!page.nextCursor || !page.rows.length) return false;
      if (!remaining) return true;
      cursor = page.rows.at(-1)!.key;
    }
  }
  private async sortedScan(collection: string, options: DocumentPageOptions, where: Readonly<Record<string, Scalar>>, order: [string, 'asc' | 'desc'], revision: string, scope: string, after?: string): Promise<DocumentPage> {
    const prefix = `${this.base(collection)}r/`;
    this.owner.core.dependencies.prefix('note_db', prefix);
    const rows = new Map<string, ObjectValue>();
    const iterator = this.candidates(collection, prefix, 'asc', undefined, false);
    while (true) {
      const next = await iterator.next();
      if (next.done) { if (next.value) throw new NoteDocumentError('index-required', `Index required for ordering ${collection}.${order[0]} beyond the bounded scan`); break; }
      const candidate = next.value;
      if (!this.changes.has(this.rowKey(collection, candidate.id))) rows.set(candidate.id, candidate.value!);
    }
    for (const change of this.changes.values()) if (change.collection === collection && change.value !== null) rows.set(change.id, change.value);
    if (rows.size > this.budget.scanRows) throw new NoteDocumentError('index-required', 'Index required for this ordered collection');
    const sign = order[1] === 'asc' ? 1 : -1;
    const candidates = [...rows].filter(([, value]) => matches(value, where)).map(([id, value]) => ({ id, value, key: scalarKey(value[order[0]]) + textKey(id) }))
      .filter(row => after === undefined || (row.key < after ? -1 : row.key > after ? 1 : 0) * sign > 0)
      .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0) * sign);
    const selected = candidates.slice(0, this.budget.pageRows);
    return { items: selected.map(row => this.returnValue(project(row.id, row.value, options.select))), revision,
      ...(candidates.length > selected.length ? { next: encodeCursor({ v: 1, scope, revision, after: selected.at(-1)!.key }) } : {}) };
  }
  private returnValue<T extends ObjectValue>(value: T): T {
    this.returnedBytes += bytes(value);
    if (this.returnedBytes > this.budget.returnBytes) throw new NoteDocumentError('document-budget', 'Invocation return byte budget exceeded');
    return structuredClone(value);
  }
  private checkWrites(writes: readonly RecordCommitWrite[]) {
    if (writes.length > this.budget.writeRows + this.budget.indexEntries + 66 || writes.reduce((sum, write) => sum + bytes(write), 0) > this.budget.writeBytes)
      throw new NoteDocumentError('document-budget', 'Transaction write or index budget exceeded');
  }
  async finishRead(): Promise<void> {
    return this.run(async () => {
      if (this.identity.mode !== 'query') throw new Error('Only a query can finish without a receipt');
      try { await this.owner.core.checkRecords([...this.checks.values()]); } finally { this.release(); }
    });
  }
  /** Called only after the host validates the operation's output schema. */
  async commit(output: JsonValue): Promise<JsonValue> {
    return this.run(async () => {
      if (this.identity.mode !== 'mutation') throw new Error('Queries cannot commit');
      if (this.replayed) { const result = structuredClone(this.replayOutput!); this.release(); return result; }
      const writes: RecordCommitWrite[] = [];
      const write = async (table: string, key: string, value: unknown, remove = false) => {
        const before = await this.readInternal(table, key, false);
        if (remove ? !before : before && isDeepStrictEqual(before.value, value)) return;
        writes.push({ table, key, expectedRevision: before?.revision ?? null, ...(remove ? { delete: true as const } : { value }) });
      };
      let indexes = 0;
      for (const change of this.changes.values()) {
        const { collection, id, before, value } = change;
        await write('note_db', this.rowKey(collection, id), { owner: this.identity.noteId, collection, id, value }, value === null);
        for (const fields of this.collection(collection).indexes ?? []) {
          const key = (row: ObjectValue) => this.indexPrefix(collection, fields) + fields.map(field => scalarKey(row[field])).join('') + textKey(id);
          const oldKey = before ? key(before.value.value) : undefined, newKey = value !== null ? key(value) : undefined;
          if (oldKey !== newKey) {
            if (oldKey) { await write('note_db', oldKey, undefined, true); indexes++; }
            if (newKey) { await write('note_db', newKey, { owner: this.identity.noteId, id }); indexes++; }
          }
        }
      }
      if (indexes > this.budget.indexEntries) throw new NoteDocumentError('document-budget', 'Index write budget exceeded');
      for (const collection of new Set([...this.changes.values()].map(change => change.collection))) {
        await this.generation(collection);
        await write('note_db', this.generationKey(collection), { owner: this.identity.noteId, token: randomUUID() });
      }
      if (!this.manifest) await write('note_db', this.manifestKey, { owner: this.identity.noteId, dataVersion: this.identity.dataVersion, collections: this.identity.collections } satisfies ModelManifest);
      for (const staged of this.staged.values()) {
        const before = this.reads.get(location(staged.table, staged.key));
        if (staged.delete ? before === undefined && staged.expectedRevision === null : before && isDeepStrictEqual(before.value, staged.value)) continue;
        writes.push(staged);
      }
      const receipt: NoteMutationReceipt = { kind: 'note-mutation-receipt', noteId: this.identity.noteId, codeVersion: this.identity.codeVersion, dataVersion: this.identity.dataVersion, invocationId: this.identity.invocationId!, fingerprint: hash(this.identity.operation), output: structuredClone(output) };
      writes.push({ table: 'records', key: this.receiptKey, expectedRevision: null, value: receipt });
      this.checkWrites(writes);
      try { await withRequestCaller(this.identity.caller, () => this.owner.core.commitRecords(writes, { checks: [...this.checks.values()] })); return structuredClone(output); } finally { this.release(); }
    });
  }
  discard(): void { this.release(); }
  private release() { this.closed = true; this.reads.clear(); this.checks.clear(); this.staged.clear(); this.changes.clear(); this.changedBytes = 0; this.generations.clear(); this.validators.clear(); }
}
function combineChecks(checks: readonly RecordStorageCheck[]): RecordStorageCheck[] {
  const result = new Map<string, RecordStorageCheck>();
  for (const check of checks) { const key = location(check.table, check.key), previous = result.get(key); if (previous && previous.expectedRevision !== check.expectedRevision) throw new RevisionConflictError(check.table, check.key, previous.expectedRevision, undefined); result.set(key, check); }
  return [...result.values()];
}
function sameSchemas(a: Readonly<Record<string, DocumentCollection>>, b: Readonly<Record<string, DocumentCollection>>) { return Object.keys(a).length === Object.keys(b).length && Object.entries(a).every(([key, value]) => b[key] && isDeepStrictEqual(value.schema, b[key]!.schema)); }
function documentPrefix(noteId: string, generation: string) { return `${noteId}/$documents/${textKey(generation)}/`; }
function location(table: string, key: string) { return JSON.stringify([table, key]); }
function name(value: unknown, label: string): asserts value is string { if (typeof value !== 'string' || !value.length || value.length > 1024 || value.includes('\0')) throw new TypeError(`Invalid ${label}`); }
function field(value: string) { if (typeof value !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(value) || ['__proto__', 'prototype', 'constructor'].includes(value)) throw new TypeError('Invalid document field'); }
function object(value: unknown): asserts value is ObjectValue { if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('Document must be an object'); }
function bytes(value: unknown) { return Buffer.byteLength(JSON.stringify(value) ?? 'null', 'utf8'); }
function stable(value: unknown): string { return JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item) ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : item); }
function hash(value: unknown) { return createHash('sha256').update(stable(value)).digest('hex'); }
/** UTF-16 code units preserve JavaScript string order, including prefix strings and lone surrogates. */
export function textKey(value: string) { let result = ''; for (let i = 0; i < value.length; i++) result += value.charCodeAt(i).toString(16).padStart(4, '0'); return result + '!'; }
/** Type-tagged scalar keys never confuse false/0 or missing/null. Doubles use sortable IEEE-754 bits. */
function scalarKey(value: unknown): string {
  if (value === undefined) return '0!'; if (value === null) return '1!'; if (typeof value === 'boolean') return value ? '21!' : '20!';
  if (typeof value === 'number' && Number.isFinite(value)) {
    const buffer = Buffer.allocUnsafe(8); buffer.writeDoubleBE(value === 0 ? 0 : value);
    if (buffer[0]! & 0x80) for (let i = 0; i < 8; i++) buffer[i] = buffer[i]! ^ 0xff; else buffer[0] = buffer[0]! ^ 0x80;
    return '3' + buffer.toString('hex') + '!';
  }
  if (typeof value === 'string' && value.length <= 2048) return '4' + textKey(value);
  throw new TypeError('Query and indexed fields must be bounded JSON scalars');
}
function matches(value: ObjectValue, where: Readonly<Record<string, Scalar>>) { return Object.entries(where).every(([field, expected]) => value[field] === expected); }
function project(id: string, value: ObjectValue, select?: readonly string[]): ObjectValue { return { ...(select ? Object.fromEntries(select.filter(key => Object.hasOwn(value, key)).map(key => [key, value[key]!])) : value), id }; }
function encodeCursor(value: Cursor) { return Buffer.from(JSON.stringify(value)).toString('base64url'); }

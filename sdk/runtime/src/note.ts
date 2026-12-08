import { z } from 'zod';
import { validateRecordRouting, type RecordRoutingDeclaration } from './record-routing';
import { collectionSchemas, validatePageOptions, type CollectionDeclarations, type CollectionModels, type CollectionObject, type CollectionReader, type CollectionScope, type CollectionWriter } from './collections';
import { operation, createEvent, operationTarget, type AnyOperation, type EventMetadata, type HandlerInput, type HandlerOutput, type InputOf, type NoteOperation, type OperationMetadata, type OutputOf } from './capabilities';
import { defineTriggers, type NoteTriggerDeclaration, type NoteTriggers } from './triggers';
import { createBindingsAccess, missingBindingNames, normalizeBindingsDeclarations, type BindingContract, type BindingsDeclarations, type BindingsReader, type BindingsWriter, type NoteBindingsSnapshot } from './bindings';
import { assertJson, freezeJson } from './json-value';
import type { NoteJobs, AgentTaskReader } from './managed-tasks';
import type { DecideRequest, DecideResult } from './decide-types';
import { OperationRejectedError } from './operation-error';
import type { ActionContext, JsonObject, JsonValue, StoreSnapshot } from './types';
import type { QueryContext, ResourceRequest, ResourcesClient } from './resources';
import type { ExecutionKind, NativeDataHost, NativeDataReader, NativeExecutionContext, NativePageOptions } from './native-data';
export { assertJson } from './json-value';
export type { NoteOperation } from './capabilities';

export const SINGLETON_COLLECTION_PREFIX = 'singleton--';
export const STATE_COLLECTION_NAME = `${SINGLETON_COLLECTION_PREFIX}--state`;
const singletonIdentifier = /^[A-Za-z][A-Za-z\d_-]*$/;
export interface SingletonDefinition<S extends CollectionObject = CollectionObject> {
  readonly schema: S;
  /** Mandatory default state returned whenever no persisted state exists (guarantees non-null reads on fresh imports). */
  readonly initial: z.input<S>;
  /** Export classification: `'content'` (default) belongs to the note; `'cache'` is transient external sync data omitted when sharing. */
  readonly scope?: CollectionScope;
}
export type StateDefinition<S extends CollectionObject = CollectionObject> = SingletonDefinition<S>;
export interface StateReader<S extends CollectionObject> {
  get(): Promise<Readonly<z.output<S>>>;
}
export interface StateWriter<S extends CollectionObject> extends StateReader<S> {
  put(value: z.input<S>): Promise<void>;
  patch(value: Partial<z.input<S>>): Promise<void>;
}
export type SingletonDeclarations = Readonly<Record<string, SingletonDefinition>>;
export interface SingletonReader<G extends SingletonDeclarations> {
  get<K extends Extract<keyof G, string>>(name: K): Promise<Readonly<z.output<G[K]['schema']>>>;
}
export interface SingletonWriter<G extends SingletonDeclarations> extends SingletonReader<G> {
  put<K extends Extract<keyof G, string>>(name: K, value: z.input<G[K]['schema']>): Promise<void>;
  patch<K extends Extract<keyof G, string>>(name: K, value: Partial<z.input<G[K]['schema']>>): Promise<void>;
}

const modelKey = Symbol.for('worka.note-model.v3');
declare const modelTypes: unique symbol;
type Shape = z.ZodType;
type ConfigShape = z.ZodObject<z.ZodRawShape>;
type ModelTypes<N> = N extends { readonly [modelTypes]?: infer T } ? NonNullable<T> : never;
export type NoteCollections<N> = ModelTypes<N> extends { collections: infer D extends CollectionDeclarations } ? D : {};
export type NoteSingletons<N> = ModelTypes<N> extends { singletons: infer G extends SingletonDeclarations } ? G : {};
export type NoteStateShape<N> = ModelTypes<N> extends { state: infer S } ? S : undefined;
export type NoteState<N> = NoteStateShape<N> extends CollectionObject ? z.output<NoteStateShape<N>> : never;
export type NoteBindings<N> = ModelTypes<N> extends { bindings: infer B extends BindingsDeclarations } ? B : {};
export type NoteBindingsValues<N> = NoteBindingsSnapshot<NoteBindings<N>>;
export type NoteConfig<N> = (ModelTypes<N> extends { config: infer C extends Shape } ? z.output<C> : {}) & NoteBindingsValues<N>;
export type AnyNote = NoteModel<CollectionDeclarations, ConfigShape | undefined, SingletonDeclarations, CollectionObject | undefined, BindingsDeclarations>;
export type Snapshot<T> = StoreSnapshot<Readonly<T>>;
type ConfigPart<C, Writable extends boolean> = C extends ConfigShape ? {
  config: { read(): Promise<Readonly<Partial<z.output<C>>>> } & (Writable extends true ? { update(value: Partial<z.input<C>>): Promise<void> } : {});
} : {};
type StatePart<S, Writable extends boolean> = S extends CollectionObject ? {
  state: Writable extends true ? StateWriter<S> : StateReader<S>;
} : {};
type Identity = Readonly<{ id: string; version: string }>;
export type ActionIdentity = Identity & Readonly<{
  /** Resolve a package-relative file bundled inside this note's source directory without hardcoding machine paths in config. */
  asset(relativePath: string): string;
}>;
export type NoteHost = Pick<ActionContext, 'notifications' | 'previews' | 'extensions'> & {subprocess:Pick<ActionContext['subprocess'],'exec'>} & { agent: Pick<ActionContext['agent'], 'guidance' | 'prepare' | 'stop'> & AgentTaskReader };
type InvokeArgs<R extends AnyOperation> = Record<string, never> extends InputOf<R> ? [input?: InputOf<R>] : [input: InputOf<R>];
export interface NoteScheduler {
  runAfter<R extends AnyOperation<'mutation' | 'action'>>(delayMs: number, target: R, ...args: InvokeArgs<R>): Promise<string>;
  runAt<R extends AnyOperation<'mutation' | 'action'>>(timestamp: number, target: R, ...args: InvokeArgs<R>): Promise<string>;
}
type ConfigOf<N> = ModelTypes<N> extends { config: infer C } ? C : undefined;
export type QueryNoteMetadata = Readonly<{ id: string; name: string; icon?: import('./note-metadata').NoteIcon; desktopId?: string }>;
export type NoteQueryContext<N> = {
  note: Identity;
  signal?: AbortSignal;
  db: CollectionReader<NoteCollections<N>>;
  singletons: SingletonReader<NoteSingletons<N>>;
  bindings: BindingsReader<NoteBindings<N>>;
  /** Reads a provider's explicitly declared local query projection or published snapshot.
   * Does not start external ingestion, login or refresh. */
  resources: Pick<ResourcesClient, 'read'>;
  notes: { lookup(query: { id: string }): Promise<QueryNoteMetadata[]> };
} & StatePart<NoteStateShape<N>, false> & ConfigPart<ConfigOf<N>, false>;
export type NoteMutationContext<N> = {
  note: Identity;
  signal?: AbortSignal;
  caller: ActionContext['caller'];
  db: CollectionWriter<NoteCollections<N>>;
  singletons: SingletonWriter<NoteSingletons<N>>;
  bindings: BindingsWriter<NoteBindings<N>>;
  scheduler: NoteScheduler;
  events: ActionContext['events'];
} & StatePart<NoteStateShape<N>, true> & ConfigPart<ConfigOf<N>, true>;
export type NoteActionContext<N> = Pick<ActionContext, 'replay' | 'signal' | 'progress' | 'caller' | 'files' | 'notes' | 'notify'> & {
  note: ActionIdentity;
  id(): string;
  idempotencyKey: string;
  bindings: BindingsReader<NoteBindings<N>>;
  resources: Pick<ResourcesClient, 'read' | 'revalidate'>;
  host: NoteHost;
  jobs: NoteJobs;
  decide<const T extends string = string>(request: DecideRequest<T>): Promise<DecideResult<T>>;
  runQuery<R extends AnyOperation<'query'>>(reference: R, ...args: InvokeArgs<R>): Promise<OutputOf<R>>;
  runMutation<R extends AnyOperation<'mutation'>>(reference: R, ...args: InvokeArgs<R>): Promise<OutputOf<R>>;
};
export interface NoteUpdate<N> {
  dataVersion: string;
  checks?: Array<{ name: string; run(context: NoteQueryContext<N>): boolean | Promise<boolean> }>;
  /** Rebuild `derived` collections and scrub machine-transient fields right after portable data import. */
  afterImport?: (context: NoteMutationContext<N>) => void | Promise<void>;
}
export interface NoteConfigDefinition<C extends ConfigShape> {
  schema: C;
  defaults: Partial<z.input<C>>;
  /** `'portable'` (default) exports declared non-binding fields with data; `'local'` omits all config on export. */
  scope?: 'portable' | 'local';
  /** Specific config keys that hold machine-local or operator-local state and must not be exported. */
  localFields?: readonly (Extract<keyof z.input<C>, string>)[];
}
export interface NoteModelDefinition<
  D extends CollectionDeclarations,
  C extends ConfigShape | undefined,
  G extends SingletonDeclarations = {},
  S extends CollectionObject | undefined = undefined,
  B extends BindingsDeclarations = {},
> {
  state?: S extends CollectionObject ? StateDefinition<S> : never;
  collections?: D;
  singletons?: G;
  bindings?: B;
  bindingContracts?: Readonly<Record<string, BindingContract>>;
  records?: readonly RecordRoutingDeclaration[];
  config?: C extends ConfigShape ? NoteConfigDefinition<C> : never;
  resources?: readonly ResourceRequest[];
  update?: NoteUpdate<NoteModel<NoInfer<D>, NoInfer<C>, NoInfer<G>, NoInfer<S>, NoInfer<B>>>;
}
export interface NoteModel<
  D extends CollectionDeclarations = {},
  C extends ConfigShape | undefined = undefined,
  G extends SingletonDeclarations = {},
  S extends CollectionObject | undefined = undefined,
  B extends BindingsDeclarations = {},
> {
  readonly [modelTypes]?: { collections: D; config: C; singletons: G; state: S; bindings: B };
  readonly [modelKey]: NoteModelDefinition<D, C, G, S, B>;
  readonly collections: CollectionModels<D>;
  query<I extends Shape | undefined = undefined, O extends Shape | undefined = undefined>(metadata: OperationMetadata<I, O, 'public'>,
    handler: (context: NoteQueryContext<NoteModel<D, C, G, S, B>>, input: HandlerInput<I>) => HandlerOutput<O>): NoteOperation<I, O, 'query'>;
  mutation<I extends Shape | undefined = undefined, O extends Shape | undefined = undefined>(metadata: OperationMetadata<I, O>,
    handler: (context: NoteMutationContext<NoteModel<D, C, G, S, B>>, input: HandlerInput<I>) => HandlerOutput<O>): NoteOperation<I, O, 'mutation'>;
  action<I extends Shape | undefined = undefined, O extends Shape | undefined = undefined>(metadata: OperationMetadata<I, O>,
    handler: (context: NoteActionContext<NoteModel<D, C, G, S, B>>, input: HandlerInput<I>) => HandlerOutput<O>): NoteOperation<I, O, 'action'>;
  event<P extends Shape>(metadata: EventMetadata<P>): ReturnType<typeof createEvent<P>>;
  triggers(declarations: readonly NoteTriggerDeclaration[]): NoteTriggers;
}

type Raw = NativeExecutionContext & { note: { id: string; version?: string; directory?: string }; signal?: AbortSignal };
function mode(raw: Raw, expected: ExecutionKind): void {
  if (raw.executionKind !== expected) throw new OperationRejectedError(`This operation requires a ${expected} execution context`);
}
function identity(raw: Raw) { return Object.freeze({ id: raw.note.id, version: raw.note.version ?? 'unknown' }); }
function actionIdentity(raw: Raw): ActionIdentity {
  const dir = raw.note.directory?.replace(/\/+$/, '');
  return Object.freeze({
    id: raw.note.id,
    version: raw.note.version ?? 'unknown',
    asset: (relativePath: string) => {
      if (typeof relativePath !== 'string' || !relativePath.trim() || relativePath !== relativePath.trim()
        || relativePath.startsWith('/') || /[\\\0]/.test(relativePath)
        || relativePath.split('/').some(part => !part || part === '.' || part === '..')) {
        throw new Error(`Invalid note asset path: ${String(relativePath)}`);
      }
      if (!dir) throw new Error('This host does not expose note package asset paths');
      return `${dir}/${relativePath}`;
    },
  });
}
function data(raw: Raw): NativeDataReader {
  if (!raw.data) throw new Error('This host does not provide ABI 4 native data sessions');
  return raw.data;
}
function writer(raw: Raw): NativeDataHost {
  mode(raw, 'mutation');
  const host = data(raw);
  if (!('put' in host)) throw new Error('A mutation requires a writable native data session');
  return host as NativeDataHost;
}
function declarations(note: unknown): CollectionDeclarations {
  const definition = noteDefinition(note);
  if (!definition) throw new Error('Missing ABI 4 note model');
  return definition.collections ?? {};
}
function collectionAccess(note: unknown, raw: Raw, writable: boolean): object {
  const collections = declarations(note);
  const declared = (name: string) => {
    if (!Object.hasOwn(collections, name)) throw new Error(`Unknown collection: ${name}`);
    return collections[name]!;
  };
  const key = (id: string) => {
    if (typeof id !== 'string' || !id.length || id.length > 512) throw new Error('Invalid record id');
    return id;
  };
  const stripId = (value: unknown, id: string | undefined, message: string): Record<string, unknown> => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(message);
    const record = value as Record<string, unknown>;
    if (!Object.hasOwn(record, 'id')) return record;
    if (id === undefined || record.id !== id) throw new Error('Document id does not match the write target');
    const { id: _id, ...business } = record;
    return business;
  };
  const parse = (name: string, value: unknown, id?: string): JsonObject => {
    value = stripId(value, id, 'Business values must be objects');
    assertJson(value);
    const parsed = declared(name).schema.parse(value);
    assertJson(parsed);
    return parsed as JsonObject;
  };
  const get = async (name: string, id: string) => {
    const def = declared(name);
    const k = key(id);
    const stored = await data(raw).get(name, k);
    if (stored !== null && stored !== undefined) return freezeJson(stored);
    const fallback = def.defaults && Object.hasOwn(def.defaults, k) ? def.defaults[k] : undefined;
    return fallback !== undefined ? freezeJson({ ...(fallback as Record<string, unknown>), id: k }) : null;
  };
  const page = async (name: string, options: NativePageOptions = {}) => {
    const request = validatePageOptions(declared(name), options);
    assertJson(request);
    return freezeJson(await data(raw).page(name, request));
  };
  const list = async (name: string, options: Pick<NativePageOptions, 'where' | 'orderBy'> = {}) => {
    if (Object.keys(options).some(key => key !== 'where' && key !== 'orderBy')) throw new Error('list accepts only where and orderBy');
    const result = await page(name, options);
    if (result.next !== undefined) throw new Error('Incomplete collection read. Use ctx.db.page and follow its cursor to read the complete result.');
    return result.items;
  };
  const find = async (name: string, options: Record<string, unknown> = {}) => {
    const def = declared(name);
    const allowedKeys = new Set(['where', 'search', 'sort', 'select', 'limit', 'scanLimit']);
    if (Object.keys(options).some(k => !allowedKeys.has(k))) throw new Error('Unknown find option');
    const limitRaw = typeof options.limit === 'number' && Number.isFinite(options.limit) ? Math.floor(options.limit) : 200;
    const limit = Math.max(1, Math.min(500, limitRaw));
    const scanRaw = typeof options.scanLimit === 'number' && Number.isFinite(options.scanLimit) ? Math.floor(options.scanLimit) : 600;
    const scanLimit = Math.max(limit, Math.min(2000, scanRaw));

    const rawWhere = (options.where ?? {}) as Record<string, unknown>;
    const pushdownWhere: Record<string, string | number | boolean | null> = {};
    const inMemorySets: Array<[string, Set<unknown>]> = [];
    for (const [field, val] of Object.entries(rawWhere)) {
      if (!Object.hasOwn(def.schema.shape, field) && field !== 'id') throw new Error(`Unknown filter field: ${field}`);
      if (Array.isArray(val)) {
        inMemorySets.push([field, new Set(val)]);
      } else if (val === null || ['string', 'number', 'boolean'].includes(typeof val)) {
        pushdownWhere[field] = val as string | number | boolean | null;
      } else if (val !== undefined) {
        throw new Error('Find filters support scalar equality or scalar arrays');
      }
    }

    const sortSpec: Array<{ field: string; direction: 'asc' | 'desc' }> = Array.isArray(options.sort)
      ? (options.sort as Array<{ field: string; direction?: 'asc' | 'desc' }>).map(s => ({ field: s.field, direction: s.direction ?? 'asc' }))
      : Object.entries((options.sort ?? {}) as Record<string, 'asc' | 'desc'>).map(([field, direction]) => ({ field, direction }));
    for (const s of sortSpec) {
      if (!Object.hasOwn(def.schema.shape, s.field) || !['asc', 'desc'].includes(s.direction)) {
        throw new Error(`Invalid sort field or direction: ${s.field}`);
      }
    }

    const searchObj = typeof options.search === 'string'
      ? { query: options.search }
      : (options.search as { query?: string; fields?: readonly string[] } | undefined);
    const needle = searchObj?.query?.trim().toLocaleLowerCase() ?? '';
    const searchFields = searchObj?.fields ? [...searchObj.fields] : undefined;
    if (searchFields) {
      for (const f of searchFields) {
        if (!Object.hasOwn(def.schema.shape, f)) throw new Error(`Unknown search field: ${f}`);
      }
    }

    const requestedSelect = Array.isArray(options.select) ? [...(options.select as string[])] : undefined;
    const neededExtra = new Set<string>();
    if (requestedSelect) {
      for (const [f] of inMemorySets) if (f !== 'id' && !requestedSelect.includes(f)) neededExtra.add(f);
      for (const s of sortSpec) if (!requestedSelect.includes(s.field)) neededExtra.add(s.field);
      if (needle) {
        const candidates = searchFields ?? Object.keys(def.schema.shape);
        for (const f of candidates) if (!requestedSelect.includes(f)) neededExtra.add(f);
      }
    }
    const pageSelect = requestedSelect ? [...requestedSelect, ...neededExtra] : undefined;
    const pushdownOrder = sortSpec.length === 1 ? { [sortSpec[0]!.field]: sortSpec[0]!.direction } : undefined;

    const scanned: Record<string, unknown>[] = [];
    let cursor: string | undefined;
    let revision = '0';
    let hitScanCeiling = false;
    do {
      const batch = await page(name, {
        ...(Object.keys(pushdownWhere).length ? { where: pushdownWhere } : {}),
        ...(pushdownOrder ? { orderBy: pushdownOrder } : {}),
        ...(pageSelect ? { select: pageSelect } : {}),
        ...(cursor ? { cursor } : {}),
      });
      revision = batch.revision;
      for (const row of batch.items as Record<string, unknown>[]) {
        scanned.push(row);
        if (scanned.length >= scanLimit) {
          if (batch.next !== undefined) hitScanCeiling = true;
          break;
        }
      }
      if (scanned.length >= scanLimit) break;
      cursor = batch.next;
    } while (cursor);

    let matched = scanned;
    if (inMemorySets.length) {
      matched = matched.filter(row => inMemorySets.every(([field, allowed]) => allowed.has(row[field])));
    }
    if (needle) {
      matched = matched.filter(row => {
        const keys = searchFields ?? Object.keys(row);
        return keys.some(k => typeof row[k] === 'string' && (row[k] as string).toLocaleLowerCase().includes(needle));
      });
    }
    if (sortSpec.length > 1) {
      matched = [...matched].sort((a, b) => {
        for (const { field, direction } of sortSpec) {
          const av = a[field], bv = b[field];
          if (av === bv) continue;
          if (av === undefined || av === null) return 1;
          if (bv === undefined || bv === null) return -1;
          const cmp = av < bv ? -1 : 1;
          return direction === 'desc' ? -cmp : cmp;
        }
        return 0;
      });
    }

    const totalMatched = matched.length;
    const sliced = matched.slice(0, limit).map(row => {
      if (!neededExtra.size || !requestedSelect) return row;
      const copy: Record<string, unknown> = { id: row.id };
      for (const f of requestedSelect) copy[f] = row[f];
      return copy;
    });
    return freezeJson({
      items: sliced,
      totalMatched,
      truncated: hitScanCeiling || totalMatched > limit,
      revision,
    });
  };
  const count = async (name: string, options: Pick<NativePageOptions, 'where'> = {}) => {
    const request = validatePageOptions(declared(name), options);
    assertJson(request);
    return data(raw).count(name, request);
  };
  const read = { get, page, list, find, count };
  if (!writable) return Object.freeze(read);
  return Object.freeze({ ...read,
    insert: async (name: string, value: unknown) => writer(raw).insert(name, parse(name, value)),
    put: async (name: string, id: string, value: unknown) => writer(raw).put(name, key(id), parse(name, value, key(id))),
    patch: async (name: string, id: string, patch: unknown) => {
      declared(name);
      const businessPatch = stripId(patch, id, 'A patch must be a business object');
      assertJson(businessPatch);
      const row = await get(name, id);
      if (!row) throw new Error(`Record not found: ${id}`);
      const { id: _id, ...value } = row;
      await writer(raw).put(name, key(id), parse(name, { ...value, ...businessPatch }));
    },
    delete: async (name: string, id: string) => { declared(name); await writer(raw).delete(name, key(id)); },
  });
}
function configAccess(note: unknown, raw: Raw, writable: boolean): object {
  const config = noteDefinition(note)?.config;
  if (!config) return {};
  const read = async () => freezeJson(config.schema.partial().parse(await data(raw).getConfig()));
  return { config: Object.freeze({ read, ...(writable ? { update: async (value: unknown) => {
    assertJson(value);
    const patch = config.schema.partial().parse(value);
    assertJson(patch);
    await writer(raw).patchConfig(patch as JsonObject);
  } } : {}) }) };
}
function singletonAccess(note: unknown, raw: Raw, writable: boolean): object {
  const definition = noteDefinition(note);
  const singletons = definition?.singletons ?? {};
  const declared = (name: string) => {
    if (!Object.hasOwn(singletons, name)) throw new Error(`Unknown singleton: ${name}`);
    return singletons[name]!;
  };
  const collectionName = (name: string) => `${SINGLETON_COLLECTION_PREFIX}${name}`;
  const get = async (name: string) => {
    const def = declared(name);
    const stored = await data(raw).get(collectionName(name), 'current');
    if (stored !== null && stored !== undefined && typeof stored === 'object' && !Array.isArray(stored)) {
      const { id: _id, ...business } = stored as Record<string, unknown>;
      return freezeJson(business);
    }
    return freezeJson(def.initial);
  };
  if (!writable) return Object.freeze({ get });
  const parse = (name: string, value: unknown): JsonObject => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Singleton values must be objects');
    assertJson(value);
    const parsed = declared(name).schema.parse(value);
    assertJson(parsed);
    return parsed as JsonObject;
  };
  return Object.freeze({
    get,
    put: async (name: string, value: unknown) => writer(raw).put(collectionName(name), 'current', parse(name, value)),
    patch: async (name: string, patch: unknown) => {
      declared(name);
      if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('A singleton patch must be an object');
      assertJson(patch);
      const current = await get(name);
      await writer(raw).put(collectionName(name), 'current', parse(name, { ...(current as Record<string, unknown>), ...(patch as Record<string, unknown>) }));
    },
  });
}
function bindingsAccess(note: unknown, raw: Raw, writable: boolean): object {
  const definition = noteDefinition(note);
  const contracts = definition?.bindingContracts;
  const readConfig = async () => {
    const cfg = await data(raw).getConfig();
    return cfg && typeof cfg === 'object' && !Array.isArray(cfg) ? (cfg as Record<string, unknown>) : {};
  };
  if (!writable) return createBindingsAccess(contracts, readConfig);
  return createBindingsAccess(contracts, readConfig, async patch => {
    assertJson(patch);
    await writer(raw).patchConfig(patch);
  });
}
function stateAccessHelper(note: unknown, raw: Raw, writable: boolean): object {
  const stateDef = noteDefinition(note)?.state;
  if (!stateDef) return {};
  const get = async () => {
    const stored = await data(raw).get(STATE_COLLECTION_NAME, 'current');
    if (stored !== null && stored !== undefined && typeof stored === 'object' && !Array.isArray(stored)) {
      const { id: _id, ...business } = stored as Record<string, unknown>;
      return freezeJson(business);
    }
    return freezeJson(stateDef.initial);
  };
  if (!writable) return { state: Object.freeze({ get }) };
  const parse = (value: unknown): JsonObject => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('State value must be an object');
    assertJson(value);
    const parsed = stateDef.schema.parse(value);
    assertJson(parsed);
    return parsed as JsonObject;
  };
  return {
    state: Object.freeze({
      get,
      put: async (value: unknown) => writer(raw).put(STATE_COLLECTION_NAME, 'current', parse(value)),
      patch: async (patch: unknown) => {
        if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('State patch must be an object');
        assertJson(patch);
        const current = await get();
        await writer(raw).put(STATE_COLLECTION_NAME, 'current', parse({ ...(current as Record<string, unknown>), ...(patch as Record<string, unknown>) }));
      },
    }),
  };
}
export function bindQueryContext<N>(note: N, raw: Raw): NoteQueryContext<N> {
  mode(raw, 'query');
  return Object.freeze({ note: identity(raw), signal: raw.signal, db: collectionAccess(note, raw, false), singletons: singletonAccess(note, raw, false),
    bindings: bindingsAccess(note, raw, false),
    notes: Object.freeze({ lookup: async (query: { id: string }) => {
      if (!query || typeof query.id !== 'string' || !query.id || Object.keys(query).some(key => key !== 'id')) throw new Error('A query may look up one note by id only');
      const notes = (raw as Partial<ActionContext>).notes;
      if (!notes) throw new Error('This host does not provide note metadata queries');
      return freezeJson((await notes.lookup({ id: query.id })).map(({ id, name, icon, desktopId }) => ({ id, name, ...(icon ? { icon } : {}), ...(desktopId ? { desktopId } : {}) })));
    } }),
    resources: Object.freeze({ read: (request: ResourceRequest) => {
      const resources = (raw as Partial<QueryContext>).resources;
      if (!resources) throw new Error('This host does not provide published resource snapshots');
      return resources.read(request);
    } }), ...stateAccessHelper(note, raw, false), ...configAccess(note, raw, false),
  }) as unknown as NoteQueryContext<N>;
}
export function bindMutationContext<N>(note: N, raw: Raw): NoteMutationContext<N> {
  mode(raw, 'mutation');
  const schedule = async (timing: { afterMs: number } | { at: number }, reference: AnyOperation<'mutation' | 'action'>, input: unknown = {}) => {
    const number = 'afterMs' in timing ? timing.afterMs : timing.at;
    if (!Number.isSafeInteger(number) || number < 0) throw new Error('Schedule time must be a nonnegative integer');
    const target = operationTarget(reference, note, ['mutation', 'action']) as { kind: 'mutation' | 'action'; name: string };
    assertJson(input);
    if (!raw.schedule) throw new Error('This host does not provide transactional scheduling');
    return raw.schedule({ timing, target, input });
  };
  return Object.freeze({ note: identity(raw), signal: raw.signal, caller: (raw as ActionContext).caller, db: collectionAccess(note, raw, true), singletons: singletonAccess(note, raw, true),
    bindings: bindingsAccess(note, raw, true),
    events: Object.freeze({ publish: (...args: Parameters<ActionContext['events']['publish']>) => {
      const events = (raw as Partial<ActionContext>).events;
      if (!events) throw new Error('This host does not provide transactional event publishing');
      return events.publish(...args);
    } }),
    scheduler: Object.freeze({ runAfter: (afterMs: number, ref: AnyOperation<'mutation' | 'action'>, input?: JsonValue) => schedule({ afterMs }, ref, input),
      runAt: (at: number, ref: AnyOperation<'mutation' | 'action'>, input?: JsonValue) => schedule({ at }, ref, input) }),
    ...stateAccessHelper(note, raw, true), ...configAccess(note, raw, true),
  }) as unknown as NoteMutationContext<N>;
}
export function bindActionContext<N>(note: N, raw: Raw): NoteActionContext<N> {
  mode(raw, 'action');
  const invoke = async (kind: 'query' | 'mutation', reference: AnyOperation, input: unknown = {}) => {
    const target = operationTarget(reference, note, [kind]);
    assertJson(input);
    if (!raw.invoke) throw new Error('This host does not provide nested operation invocation');
    return raw.invoke({ kind, name: target.name, input });
  };
  const action = raw as ActionContext;
  const { agent, notifications, previews, extensions, subprocess } = action;
  const submitJob = (kind: 'infer' | 'runAgent', request: import('./types').AgentRunRequest, options: { onComplete: AnyOperation<'mutation' | 'action'>; title?: string; dedupeKey?: string; cooldownMs?: number; output?: z.ZodType }) => {
    const onComplete = operationTarget(options.onComplete, note, ['mutation', 'action']) as { kind: 'mutation' | 'action'; name: string };
    assertJson(request);
    if (!raw.jobs) throw new Error('This host does not provide managed tasks');
    const output = options.output ? z.toJSONSchema(options.output, { io: 'output', unrepresentable: 'throw' }) as import('./contracts').JsonSchema : undefined;
    return raw.jobs[kind]({ request, onComplete, ...(options.title ? { title: options.title } : {}), ...(options.dedupeKey ? { dedupeKey: options.dedupeKey } : {}), ...(options.cooldownMs !== undefined ? { cooldownMs: options.cooldownMs } : {}), ...(output ? { output } : {}) });
  };
  return Object.freeze({ note: actionIdentity(raw), signal: raw.signal, progress: action.progress, caller: action.caller,
    ...(action.replay ? { replay: true as const } : {}), id: () => crypto.randomUUID(),
    idempotencyKey: action.caller?.requestId ?? `execution:${action.caller?.id ?? crypto.randomUUID()}`,
    bindings: bindingsAccess(note, raw, false),
    files: action.files, notes: action.notes, notify: action.notify,
    resources: Object.freeze({ read: (request: ResourceRequest) => action.resources.read(request), revalidate: (request: ResourceRequest) => action.resources.revalidate(request) }),
    host: Object.freeze({ agent: Object.freeze({
      ...(agent?.guidance ? { guidance: agent.guidance.bind(agent) } : {}),
      ...(agent?.prepare ? { prepare: agent.prepare.bind(agent) } : {}),
      ...(agent?.stop ? { stop: agent.stop.bind(agent) } : {}),
      result: (runId: string) => agent.result(runId, { wait: false }),
    }), notifications, previews, extensions, subprocess:Object.freeze({exec:subprocess?.exec?.bind(subprocess)}) }),
    decide: async <const T extends string = string>(request: DecideRequest<T>): Promise<DecideResult<T>> => {
      assertJson(request);
      if (!raw.decide) {
        const answers = Object.fromEntries(request.items.map(item => {
          const first = typeof item.choices[0] === 'string' ? item.choices[0] : item.choices[0]!.value;
          return [item.id, { choice: (item.fallback ?? first) as T, confidence: 0 }];
        }));
        return { answers, backend: 'degraded', degraded: true };
      }
      return raw.decide(request as unknown as DecideRequest<string>) as Promise<DecideResult<T>>;
    },
    jobs: Object.freeze({
      infer: (request: import('./managed-tasks').InferenceRequest, options: { onComplete: AnyOperation<'mutation' | 'action'>; title?: string; dedupeKey?: string; cooldownMs?: number; output?: z.ZodType }) => submitJob('infer', request, options),
      result: (taskId:string) => {if(!raw.jobs)throw new Error('This host does not provide managed tasks');return raw.jobs.result(taskId);},
      cancel: (taskId:string) => {if(!raw.jobs)throw new Error('This host does not provide managed tasks');return raw.jobs.cancel(taskId);},
      runAgent: (request: import('./types').AgentRunRequest, options: { onComplete: AnyOperation<'mutation' | 'action'>; title?: string; dedupeKey?: string; cooldownMs?: number; output?: z.ZodType }) => submitJob('runAgent', request, options),
    }),
    runQuery: (reference: AnyOperation<'query'>, input?: JsonValue) => invoke('query', reference, input),
    runMutation: (reference: AnyOperation<'mutation'>, input?: JsonValue) => invoke('mutation', reference, input),
  }) as unknown as NoteActionContext<N>;
}
export function defineNote<
  const D extends CollectionDeclarations = {},
  C extends ConfigShape | undefined = undefined,
  const G extends SingletonDeclarations = {},
  S extends CollectionObject | undefined = undefined,
  const B extends BindingsDeclarations = {},
>(definition: NoteModelDefinition<D, C, G, S, B>): NoteModel<D, C, G, S, B> {
  if (!definition || typeof definition !== 'object' || Object.keys(definition).some(key => !['state', 'collections', 'singletons', 'bindings', 'config', 'resources', 'update', 'records'].includes(key)))
    throw new Error('ABI 4 notes support only state, collections, bindings, singletons, config, resources, records, and update');
  if (definition.update && Object.keys(definition.update).some(key => !['dataVersion', 'checks', 'afterImport'].includes(key)))
    throw new Error('Model update accepts only dataVersion, checks, and afterImport');
  if (definition.update?.afterImport !== undefined && typeof definition.update.afterImport !== 'function')
    throw new Error('Model update.afterImport must be a function');
  for (const name of Object.keys(definition.collections ?? {})) {
    if (name.startsWith(SINGLETON_COLLECTION_PREFIX)) throw new Error(`Collection name ${name} uses reserved prefix ${SINGLETON_COLLECTION_PREFIX}`);
  }
  let normalizedState: SingletonDefinition | undefined;
  if (definition.state !== undefined) {
    const sdef = definition.state as unknown as SingletonDefinition;
    if (!sdef || typeof sdef !== 'object' || Array.isArray(sdef)
      || Object.keys(sdef).some(k => !['schema', 'initial', 'scope'].includes(k))
      || !(sdef.schema instanceof z.ZodObject)) {
      throw new Error('Invalid state declaration: expected { schema: z.object(...), initial: {...}, scope?: "content" | "cache" }');
    }
    if (Object.hasOwn(sdef.schema.shape, 'id')) throw new Error('Note state: id is a system field');
    if (sdef.scope !== undefined && sdef.scope !== 'content' && sdef.scope !== 'cache' && sdef.scope !== 'derived')
      throw new Error('Invalid scope for note state');
    assertJson(sdef.initial);
    const parsedInitial = sdef.schema.parse(sdef.initial);
    assertJson(parsedInitial);
    normalizedState = Object.freeze({ schema: sdef.schema, initial: freezeJson(parsedInitial), ...(sdef.scope ? { scope: sdef.scope } : {}) });
  }
  const singletonEntries: Array<[string, SingletonDefinition]> = [];
  if (definition.singletons !== undefined) {
    if (!definition.singletons || typeof definition.singletons !== 'object' || Array.isArray(definition.singletons))
      throw new Error('Invalid singletons declaration');
    const entries = Object.entries(definition.singletons);
    if (entries.length > 16) throw new Error('A note may declare at most 16 singletons');
    for (const [name, sdef] of entries) {
      if (!singletonIdentifier.test(name) || name.startsWith(SINGLETON_COLLECTION_PREFIX)
        || !sdef || typeof sdef !== 'object' || Array.isArray(sdef)
        || Object.keys(sdef).some(k => !['schema', 'initial', 'scope'].includes(k))
        || !(sdef.schema instanceof z.ZodObject)) {
        throw new Error(`Invalid singleton declaration: ${name}`);
      }
      if (Object.hasOwn(sdef.schema.shape, 'id')) throw new Error(`Singleton ${name}: id is a system field`);
      if (sdef.scope !== undefined && sdef.scope !== 'content' && sdef.scope !== 'cache' && sdef.scope !== 'derived')
        throw new Error(`Invalid scope for singleton ${name}`);
      assertJson(sdef.initial);
      const parsedInitial = sdef.schema.parse(sdef.initial);
      assertJson(parsedInitial);
      singletonEntries.push([name, Object.freeze({ schema: sdef.schema, initial: freezeJson(parsedInitial), ...(sdef.scope ? { scope: sdef.scope } : {}) })]);
    }
  }
  const bindingContracts = normalizeBindingsDeclarations(definition.bindings);
  const mergedDeclarations: CollectionDeclarations = {
    ...(definition.collections ?? {}),
    ...(normalizedState ? { [STATE_COLLECTION_NAME]: { schema: normalizedState.schema, ...(normalizedState.scope ? { scope: normalizedState.scope } : {}), defaults: { current: normalizedState.initial } } } : {}),
    ...Object.fromEntries(singletonEntries.map(([name, sdef]) => [
      `${SINGLETON_COLLECTION_PREFIX}${name}`,
      { schema: sdef.schema, ...(sdef.scope ? { scope: sdef.scope } : {}), defaults: { current: sdef.initial } },
    ])),
  };
  const userCollections = collectionSchemas(definition.collections);
  const allCollections = collectionSchemas(mergedDeclarations);
  if (definition.config && !(definition.config.schema instanceof z.ZodObject)) throw new Error('Config schema must be an object');
  let effectiveConfig: { schema: ConfigShape; defaults: JsonObject; scope?: 'portable' | 'local'; localFields?: readonly string[] } | undefined;
  const bindingConfigShape: Record<string, z.ZodType> = {};
  if (bindingContracts) {
    for (const [key, contract] of Object.entries(bindingContracts)) {
      if (contract.kind === 'path' || contract.kind === 'note') {
        bindingConfigShape[key] = contract.multiple ? z.array(z.string()).optional() : z.string().optional();
      }
    }
  }
  if (definition.config) {
    if (definition.config.scope !== undefined && definition.config.scope !== 'portable' && definition.config.scope !== 'local') {
      throw new Error('Config scope must be "portable" or "local"');
    }
    const localFields = definition.config.localFields
      ? [...new Set(definition.config.localFields.map(f => String(f).trim()).filter(Boolean))]
      : undefined;
    if (localFields) {
      for (const f of localFields) {
        if (!Object.hasOwn(definition.config.schema.shape, f)) {
          throw new Error(`Unknown config localFields entry: ${f}`);
        }
      }
    }
    const extraShape = Object.fromEntries(
      Object.entries(bindingConfigShape).filter(([key]) => !Object.hasOwn(definition.config!.schema.shape, key)),
    );
    const mergedSchema = Object.keys(extraShape).length
      ? definition.config.schema.extend(extraShape)
      : definition.config.schema;
    effectiveConfig = Object.freeze({
      schema: mergedSchema,
      defaults: freezeJson(mergedSchema.partial().parse(definition.config.defaults)) as JsonObject,
      ...(definition.config.scope ? { scope: definition.config.scope } : {}),
      ...(localFields?.length ? { localFields: freezeJson(localFields) } : {}),
    });
  } else if (Object.keys(bindingConfigShape).length > 0) {
    effectiveConfig = Object.freeze({
      schema: z.looseObject(bindingConfigShape),
      defaults: freezeJson({}),
    });
  }
  if (definition.resources && definition.resources.length > 32) throw new Error('A note may declare at most 32 resource needs');
  const records = validateRecordRouting(definition.records);
  for (const source of records) if (source.collection && !definition.collections?.[source.collection]) throw Error(`Unknown record routing collection: ${source.collection}`);
  const captured = Object.freeze({ ...definition,
    ...(normalizedState ? { state: normalizedState } : {}),
    ...(bindingContracts ? { bindingContracts } : {}),
    ...(records.length ? { records: freezeJson(records) } : {}),
    collections: Object.freeze(Object.fromEntries(allCollections.map(item => [item.name, item.definition]))),
    ...(singletonEntries.length ? { singletons: Object.freeze(Object.fromEntries(singletonEntries)) } : {}),
    ...(effectiveConfig ? { config: effectiveConfig } : {}),
    ...(definition.resources ? { resources: freezeJson(definition.resources) } : {}),
  }) as unknown as NoteModelDefinition<D, C, G, S, B>;
  const build = (kind: ExecutionKind, metadata: OperationMetadata<any, any, any>, run: (context: any, input: any) => any) => {
    if (metadata.requiresBindings?.length) {
      if (kind !== 'action') throw new Error('requiresBindings may only be declared on actions; queries and mutations remain unblocked');
      for (const name of metadata.requiresBindings) {
        if (!captured.bindingContracts || !Object.hasOwn(captured.bindingContracts, name)) {
          throw new Error(`Action requires undeclared binding: ${name}`);
        }
      }
    }
    return operation(kind, { ...metadata, visibility: metadata.visibility ?? (kind === 'query' ? 'public' : 'private'), model: note }, async (raw: Raw, input: unknown) => {
      mode(raw, kind);
      if (kind === 'action' && metadata.requiresConfig !== false && captured.config) {
        if (!captured.config.schema.safeParse(await data(raw).getConfig()).success)
          throw new OperationRejectedError('Complete this note’s configuration before running this action');
      }
      if (kind === 'action' && metadata.requiresBindings?.length) {
        const cfg = await data(raw).getConfig();
        const missing = missingBindingNames(captured.bindingContracts, cfg && typeof cfg === 'object' && !Array.isArray(cfg) ? cfg as Record<string, unknown> : {}, metadata.requiresBindings);
        if (missing.length) {
          throw new OperationRejectedError(`Missing required note bindings before running this action: ${missing.join(', ')}`);
        }
      }
      const context = kind === 'query' ? bindQueryContext(note, raw)
        : kind === 'mutation' ? bindMutationContext(note, raw) : bindActionContext(note, raw);
      return run(context, input);
    });
  };
  const note = { [modelKey]: captured, collections: Object.freeze(Object.fromEntries(userCollections.map(item => [item.name, item.model]))),
    query: (metadata: OperationMetadata<any, any, any>, run: (context: any, input: any) => any) => build('query', metadata, run),
    mutation: (metadata: OperationMetadata<any, any>, run: (context: any, input: any) => any) => build('mutation', metadata, run),
    action: (metadata: OperationMetadata<any, any>, run: (context: any, input: any) => any) => build('action', metadata, run),
    event: (metadata: EventMetadata<any>) => createEvent({ ...metadata, visibility: metadata.visibility ?? 'private', model: note }),
    triggers: (declarations: readonly NoteTriggerDeclaration[]) => defineTriggers(note, declarations),
  } as unknown as NoteModel<D, C, G, S, B>;
  return Object.freeze(note);
}
export function noteDefinition(value: unknown): NoteModelDefinition<CollectionDeclarations, ConfigShape, SingletonDeclarations, CollectionObject | undefined, BindingsDeclarations> | undefined {
  return value !== null && typeof value === 'object' ? (value as { [modelKey]?: NoteModelDefinition<CollectionDeclarations, ConfigShape, SingletonDeclarations, CollectionObject | undefined, BindingsDeclarations> })[modelKey] : undefined;
}
export async function validateNoteModel(note: unknown, raw: Raw): Promise<void> {
  const definition = noteDefinition(note);
  if (!definition) throw new Error('Missing ABI 4 note model');
  if (definition.config) assertJson(definition.config.schema.partial().parse(await data(raw).getConfig()));
}
export async function checkNoteModel(note: unknown, name: string, raw: Raw): Promise<boolean> {
  const check = noteDefinition(note)?.update?.checks?.find(item => item.name === name);
  if (!check) throw new Error(`Unknown model check: ${name}`);
  return await check.run(bindQueryContext(note as NoteModel<CollectionDeclarations, ConfigShape>, raw)) === true;
}
export async function afterImportNoteModel(note: unknown, raw: Raw): Promise<null> {
  const hook = noteDefinition(note)?.update?.afterImport;
  if (!hook) return null;
  await hook(bindMutationContext(note as NoteModel<CollectionDeclarations, ConfigShape>, raw));
  return null;
}

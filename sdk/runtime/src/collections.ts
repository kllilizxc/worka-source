import { z } from 'zod';
import type { JsonSchema } from './contracts';
import type { JsonObject } from './types';
import { assertJson, freezeJson } from './json-value';
import type { NativePage, NativePageOptions } from './native-data';

export type CollectionScope = 'content' | 'cache' | 'derived';
export type CollectionObject = z.ZodObject<z.ZodRawShape>;
export interface CollectionDefinition<S extends CollectionObject = CollectionObject> {
  readonly schema: S;
  readonly indexes?: readonly (readonly string[])[];
  /** Export classification: `'content'` (default) belongs to the note; `'cache'` is transient external sync data omitted when sharing. */
  readonly scope?: CollectionScope;
  /** Non-null fallback documents keyed by document `id` when no row has been written yet. */
  readonly defaults?: Readonly<Record<string, z.input<S>>>;
}
export type CollectionDeclarations = Readonly<Record<string, CollectionDefinition>>;
/** Persisted collection contracts contain business fields only; id is always a system field. */
export interface CollectionContract {
  schema: JsonSchema;
  indexes?: string[][];
  scope?: CollectionScope;
  defaults?: Record<string, JsonObject>;
}
export type CollectionPage<T> = NativePage<T>;
export type CollectionPageInput = z.input<typeof pageInput>;
export const pageInput = /* @__PURE__ */ (() => z.strictObject({ cursor: z.string().min(1).max(32768).optional() }))();
export type RecordSchema<S extends CollectionObject> = z.ZodObject<S['shape'] & { id: z.ZodString }>;
export type ProjectedSchema<S extends CollectionObject, F extends keyof S['shape']> = z.ZodObject<Pick<S['shape'], F> & { id: z.ZodString }>;
export type PageSchema<R extends z.ZodType> = z.ZodObject<{
  items: z.ZodArray<R>; revision: z.ZodString; next: z.ZodOptional<z.ZodString>;
}>;
export interface CollectionModel<S extends CollectionObject> {
  readonly recordSchema: RecordSchema<S>;
  pageSchema(): PageSchema<RecordSchema<S>>;
  pageSchema<const F extends readonly Extract<keyof S['shape'], string>[]>(fields: F): PageSchema<ProjectedSchema<S, F[number]>>;
}
export type CollectionModels<D extends CollectionDeclarations> = { readonly [K in keyof D]: CollectionModel<D[K]['schema']> };
export type CollectionRow<D extends CollectionDefinition> = z.output<D['schema']> & { id: string };
export type CollectionValue<D extends CollectionDefinition> = z.input<D['schema']>;
export type CollectionField<D extends CollectionDefinition> = Extract<keyof D['schema']['shape'], string>;
type SelectedRow<D extends CollectionDefinition, F extends readonly CollectionField<D>[] | undefined> = F extends readonly CollectionField<D>[]
  ? Pick<CollectionRow<D>, F[number] | 'id'> : CollectionRow<D>;
export type PageOptions<D extends CollectionDefinition, F extends readonly CollectionField<D>[] | undefined = undefined> =
  Omit<NativePageOptions, 'where' | 'orderBy' | 'select'> & {
    where?: Partial<{ [K in CollectionField<D>]: Extract<z.output<D['schema']['shape'][K]>, string | number | boolean | null> }> & { id?: string };
    orderBy?: Partial<Record<CollectionField<D>, 'asc' | 'desc'>>;
    select?: F;
  };
export type FindScalar = string | number | boolean | null;
export interface FindOptions<D extends CollectionDefinition, F extends readonly CollectionField<D>[] | undefined = undefined> {
  /** Scalar equality or `readonly scalar[]` IN-set filter evaluated inside the worker. */
  where?: Partial<{
    [K in CollectionField<D>]:
      | Extract<z.output<D['schema']['shape'][K]>, FindScalar>
      | readonly Extract<z.output<D['schema']['shape'][K]>, FindScalar>[];
  }> & { id?: string | readonly string[] };
  /** Case-insensitive substring search across `fields` (defaults to all top-level string fields). */
  search?: string | { query: string; fields?: readonly CollectionField<D>[] };
  /** Multi-field sort; single-field native index order is pushed down when possible. */
  sort?: Partial<Record<CollectionField<D>, 'asc' | 'desc'>> | readonly { field: CollectionField<D>; direction?: 'asc' | 'desc' }[];
  select?: F;
  /** Maximum matched items returned to the caller (default 200, max 500). */
  limit?: number;
  /** Maximum underlying collection rows scanned inside the worker (default 600, max 2000). */
  scanLimit?: number;
}
export interface FindResult<T> {
  items: T[];
  totalMatched: number;
  truncated: boolean;
  revision: string;
}
export interface CollectionReader<D extends CollectionDeclarations> {
  get<K extends Extract<keyof D, string>>(collection: K, id: string): Promise<CollectionRow<D[K]> | null>;
  list<K extends Extract<keyof D, string>>(collection: K, options?: Pick<PageOptions<D[K]>, 'where' | 'orderBy'>): Promise<CollectionRow<D[K]>[]>;
  page<K extends Extract<keyof D, string>, const F extends readonly CollectionField<D[K]>[] | undefined = undefined>(collection: K, options?: PageOptions<D[K], F>): Promise<CollectionPage<SelectedRow<D[K], F>>>;
  count<K extends Extract<keyof D, string>>(collection: K, options?: Pick<PageOptions<D[K]>, 'where'>): Promise<number>;
  find<K extends Extract<keyof D, string>, const F extends readonly CollectionField<D[K]>[] | undefined = undefined>(collection: K, options?: FindOptions<D[K], F>): Promise<FindResult<SelectedRow<D[K], F>>>;
}
export interface CollectionWriter<D extends CollectionDeclarations> extends CollectionReader<D> {
  insert<K extends Extract<keyof D, string>>(collection: K, value: CollectionValue<D[K]>): Promise<string>;
  put<K extends Extract<keyof D, string>>(collection: K, id: string, value: CollectionValue<D[K]> & { id?: string }): Promise<void>;
  patch<K extends Extract<keyof D, string>>(collection: K, id: string, value: Partial<CollectionValue<D[K]>> & { id?: string }): Promise<void>;
  delete<K extends Extract<keyof D, string>>(collection: K, id: string): Promise<void>;
}
const identifier = /^[A-Za-z][A-Za-z\d_-]*$/;
const idSchema = /* @__PURE__ */ (() => z.string().min(1).max(512))();
function pageSchema<R extends z.ZodType>(record: R): PageSchema<R> {
  return z.strictObject({ items: z.array(record), revision: z.string().min(1), next: z.string().min(1).optional() });
}
export function collectionSchemas(declarations: CollectionDeclarations = {}) {
  if (Object.keys(declarations).length > 32) throw new Error('A note may declare at most 32 collections');
  return Object.entries(declarations).map(([name, definition]) => {
    if (!identifier.test(name) || !definition || typeof definition !== 'object' || Array.isArray(definition)
      || Object.keys(definition).some(key => !['schema', 'indexes', 'scope', 'defaults'].includes(key)) || !(definition.schema instanceof z.ZodObject))
      throw new Error(`Invalid native collection declaration: ${name}`);
    if (Object.hasOwn(definition.schema.shape, 'id')) throw new Error(`Collection ${name}: id is a system field`);
    if (definition.scope !== undefined && definition.scope !== 'content' && definition.scope !== 'cache' && definition.scope !== 'derived')
      throw new Error(`Invalid scope for collection ${name}`);
    let parsedDefaults: Record<string, JsonObject> | undefined;
    if (definition.defaults !== undefined) {
      if (!definition.defaults || typeof definition.defaults !== 'object' || Array.isArray(definition.defaults))
        throw new Error(`Invalid defaults for collection ${name}`);
      const defaultEntries = Object.entries(definition.defaults);
      if (defaultEntries.length > 64) throw new Error(`Collection ${name} supports at most 64 default documents`);
      parsedDefaults = {};
      for (const [docId, rawValue] of defaultEntries) {
        if (['__proto__', 'prototype', 'constructor'].includes(docId)) throw new Error(`Invalid default document id: ${docId}`);
        idSchema.parse(docId);
        assertJson(rawValue);
        const parsed = definition.schema.parse(rawValue);
        assertJson(parsed);
        parsedDefaults[docId] = freezeJson(parsed) as JsonObject;
      }
      parsedDefaults = freezeJson(parsedDefaults);
    }
    const indexes = definition.indexes?.map(fields => [...fields]);
    if (indexes && (indexes.length > 16 || indexes.some(fields => !fields.length || fields.length > 8
      || new Set(fields).size !== fields.length || fields.some(field => !Object.hasOwn(definition.schema.shape, field)))))
      throw new Error(`Invalid indexes for collection ${name}`);
    // The complete schema validates writes. Projection retains field constraints,
    // not whole-row refinements whose dependencies may have been omitted.
    const recordSchema = definition.schema.safeExtend({ id: idSchema });
    const model = Object.freeze({ recordSchema, pageSchema: (fields?: readonly string[]) => {
      if (fields === undefined) return pageSchema(recordSchema);
      if (!Array.isArray(fields) || new Set(fields).size !== fields.length || fields.some(field => !Object.hasOwn(definition.schema.shape, field)))
        throw new Error(`Invalid projection fields for collection ${name}`);
      return pageSchema(z.strictObject({ ...Object.fromEntries(fields.map(field => [field, definition.schema.shape[field]])), id: idSchema }));
    } });
    const contract: CollectionContract = { schema: z.toJSONSchema(definition.schema, { io: 'output', unrepresentable: 'throw' }) as JsonSchema,
      ...(indexes?.length ? { indexes } : {}),
      ...(definition.scope ? { scope: definition.scope } : {}),
      ...(parsedDefaults && Object.keys(parsedDefaults).length ? { defaults: parsedDefaults } : {}) };
    return { name, definition: Object.freeze({ schema: definition.schema, ...(indexes ? { indexes: Object.freeze(indexes.map(fields => Object.freeze(fields))) } : {}), ...(definition.scope ? { scope: definition.scope } : {}), ...(parsedDefaults ? { defaults: parsedDefaults } : {}) }), model, contract };
  });
}
export function validatePageOptions(declaration: CollectionDefinition, options: NativePageOptions = {}): NativePageOptions {
  const fields = declaration.schema.shape;
  if (Object.keys(options).some(key => !['where', 'orderBy', 'select', 'cursor'].includes(key))) throw new Error('Unknown page option');
  pageInput.parse({ cursor: options.cursor });
  for (const [field, value] of Object.entries(options.where ?? {})) {
    if (!Object.hasOwn(fields, field) && field !== 'id') throw new Error(`Unknown filter field: ${field}`);
    if (value !== null && !['string', 'number', 'boolean'].includes(typeof value) || typeof value === 'number' && !Number.isFinite(value))
      throw new Error('Page filters support finite scalar equality only');
  }
  const ordering = Object.entries(options.orderBy ?? {});
  if (ordering.length > 1 || ordering.some(([field, direction]) => !Object.hasOwn(fields, field) || !['asc', 'desc'].includes(direction)))
    throw new Error('orderBy accepts one declared business field');
  if (options.select && (!Array.isArray(options.select) || new Set(options.select).size !== options.select.length
    || options.select.some(field => !Object.hasOwn(fields, field)))) throw new Error('select accepts declared top-level business fields');
  return options;
}

import { z } from 'zod';
import { collectionSchemas } from './collections';
import { noteDefinition } from './note';
import { triggerContracts } from './triggers';
import { assertJson, freezeJson } from './json-value';
import type { JsonValue } from './types';
import type { NoteCapability, NoteExecutableContract, JsonSchema } from './contracts';
import { NOTE_ABI } from './contracts';
import type { ExecutionKind, OperationTarget } from './native-data';
import { OperationRejectedError } from './operation-error';
export { z };

const definitionKey = Symbol.for('worka.note-capability.v3');
const namesKey = Symbol.for('worka.note-operation-names.v3');
const registry = globalThis as typeof globalThis & { [namesKey]?: WeakMap<object, string> };
const names = registry[namesKey] ?? new WeakMap<object, string>();
if (!registry[namesKey]) Object.defineProperty(registry, namesKey, { value: names });
declare const operationTypes: unique symbol;
export interface Metadata {
  description?: string;
  model?: unknown;
  requiresConfig?: boolean;
  /** External bindings required before running this action (never blocks queries or views). */
  requiresBindings?: readonly string[];
  /** @deprecated Ignored; retained so existing note source continues to typecheck. */
  external?: boolean;
  visibility?: 'public' | 'private';
  objectRef?: string;
  objectLabel?: string;
  revision?: string;
  receipt?: 'none' | 'idempotent' | 'queryable';
  /** Shorthand for `receipt: 'idempotent'`: safe to re-run after a timeout or host interruption without manual review. */
  idempotent?: boolean;
}
type Visibility = NonNullable<Metadata['visibility']>;
export type AuthorMetadata<Default extends Visibility = 'private'> = Omit<Metadata, 'description' | 'visibility'> &
  (Default extends 'public'
    ? { visibility?: 'public'; description: string } | { visibility: 'private'; description?: string }
    : { visibility: 'public'; description: string } | { visibility?: 'private'; description?: string });
export type OperationMetadata<I extends z.ZodType | undefined = undefined, O extends z.ZodType | undefined = undefined, Default extends Visibility = 'private'> =
  AuthorMetadata<Default> & { input?: I; output?: O };
export type EventMetadata<S extends z.ZodType> = AuthorMetadata & { name: string; payload: S; settleMs?: number };
export type OperationInput<I> = I extends z.ZodType ? z.input<I> : Record<string, never>;
export type HandlerInput<I> = I extends z.ZodType ? z.output<I> : Record<string, never>;
export type OperationOutput<O> = O extends z.ZodType ? z.output<O> : null;
export type HandlerOutput<O> = O extends z.ZodType ? z.input<O> | Promise<z.input<O>> : undefined | Promise<void>;
/** An opaque reference. Registered operations deliberately have no call signature. */
export interface NoteOperation<I extends z.ZodType | undefined = undefined, O extends z.ZodType | undefined = undefined, K extends ExecutionKind = ExecutionKind> {
  readonly kind: K;
  readonly [operationTypes]?: { input: OperationInput<I>; output: OperationOutput<O> };
}
export type AnyOperation<K extends ExecutionKind = ExecutionKind> = NoteOperation<any, any, K>;
export type InputOf<R> = R extends { readonly [operationTypes]?: { input: infer I } } ? I : never;
export type OutputOf<R> = R extends { readonly [operationTypes]?: { output: infer O } } ? O : never;
export interface Definition extends Metadata {
  kind: ExecutionKind | 'event';
  input?: z.ZodType;
  output: z.ZodType;
  name?: string;
  settleMs?: number;
  execute?: (input: unknown, context: unknown) => Promise<unknown>;
}
const emptyInput = /* @__PURE__ */ z.strictObject({});
const emptyOutput = /* @__PURE__ */ z.null();
export function operation<I extends z.ZodType | undefined, O extends z.ZodType | undefined, K extends ExecutionKind, C>(
  kind: K, definition: Metadata & { input?: I; output?: O }, handler: (context: C, input: HandlerInput<I>) => HandlerOutput<O>,
): NoteOperation<I, O, K> {
  const inputSchema = definition.input ?? emptyInput;
  const outputSchema = definition.output ?? emptyOutput;
  const execute = async (wire: unknown, context: unknown): Promise<unknown> => {
    const input = await inputSchema.parseAsync(wire === undefined && definition.input === undefined ? {} : wire);
    assertJson(input);
    const value = await handler(context as C, input as HandlerInput<I>);
    if (definition.output === undefined) {
      if (value !== undefined) {
        const message = 'An operation without output must not return a business value';
        // Mutation writes are committed only after output validation, so this
        // is a known failure. Actions may already have performed effects.
        throw kind === 'mutation' ? new OperationRejectedError(message) : new Error(message);
      }
      return null;
    }
    const result = await outputSchema.safeParseAsync(value);
    if (!result.success) throw new Error(`Capability output is invalid after execution: ${result.error.message}`);
    assertJson(result.data);
    return result.data;
  };
  if (definition.idempotent === true && definition.receipt !== undefined && definition.receipt !== 'idempotent')
    throw new Error('idempotent: true conflicts with a non-idempotent receipt declaration');
  if (definition.idempotent === false && definition.receipt === 'idempotent')
    throw new Error('idempotent: false conflicts with receipt: "idempotent"');
  const normalizedReceipt = definition.idempotent === true ? 'idempotent' : definition.receipt;
  const captured: Definition = Object.freeze({
    ...definition,
    ...(normalizedReceipt !== undefined ? { receipt: normalizedReceipt } : {}),
    kind,
    input: inputSchema,
    output: outputSchema,
    execute,
  });
  const reference = { kind };
  Object.defineProperty(reference, definitionKey, { value: captured });
  return Object.freeze(reference) as NoteOperation<I, O, K>;
}
export interface EventPublisher {
  events: { publish(name: string, payload: JsonValue, options?: { key?: string; exclusive?: boolean }): Promise<{ id: string; duplicate: boolean }> };
}
export interface NoteEvent<S extends z.ZodType> {
  readonly name: string;
  publish(context: EventPublisher, payload: z.input<S>, options?: { key?: string; exclusive?: boolean }): Promise<{ id: string; duplicate: boolean }>;
}
export function createEvent<S extends z.ZodType>(definition: Metadata & { name: string; payload: S; settleMs?: number }): Readonly<NoteEvent<S>> {
  const captured: Definition = Object.freeze({ ...definition, kind: 'event', output: definition.payload });
  const event: NoteEvent<S> = { name: definition.name, async publish(context, payload, options) {
    const value = await definition.payload.parseAsync(payload);
    assertJson(value);
    return context.events.publish(captured.name!, value, options);
  } };
  Object.defineProperty(event, definitionKey, { value: captured });
  return Object.freeze(event);
}
export function capabilityDefinition(value: unknown): Definition | undefined {
  if (!value || typeof value !== 'object') return;
  return (value as { [definitionKey]?: Definition })[definitionKey];
}
export function operationTarget(reference: unknown, note: unknown, kinds: readonly ExecutionKind[]): OperationTarget {
  const definition = capabilityDefinition(reference);
  const name = reference && typeof reference === 'object' ? names.get(reference) : undefined;
  if (!definition || definition.model !== note || !kinds.includes(definition.kind as ExecutionKind) || !name)
    throw new Error('The operation must be an exported reference of the expected kind from this note');
  return { kind: definition.kind as ExecutionKind, name };
}
export function schema(value: z.ZodType, io: 'input' | 'output'): JsonSchema {
  return JSON.parse(JSON.stringify(z.toJSONSchema(value, { io, unrepresentable: 'throw' }))) as JsonSchema;
}
function describe(name: string, definition: Definition): NoteCapability {
  if (!/^[A-Za-z][A-Za-z\d_.-]*$/.test(name)) throw new Error(`Invalid capability name: ${name}`);
  if (definition.visibility !== 'private' && !definition.description?.trim()) throw new Error(`Public capability ${name} requires a description`);
  for (const key of ['objectRef', 'objectLabel', 'revision'] as const)
    if (definition[key] !== undefined && !definition[key]!.startsWith('/')) throw new Error(`${name}.${key} must be a JSON pointer`);
  return { name, description: definition.description?.trim() || name,
    ...(definition.input ? { inputSchema: schema(definition.input, 'input') } : {}), outputSchema: schema(definition.output, 'output'),
    ...(definition.kind === 'event' ? {} : { executionKind: definition.kind }),
    ...(definition.kind === 'event' && definition.settleMs !== undefined ? { settleMs: definition.settleMs } : {}),
    ...(definition.visibility === 'private' ? { visibility: 'private' as const } : {}),
    ...(definition.requiresBindings?.length ? { requiresBindings: [...definition.requiresBindings] } : {}),
    ...Object.fromEntries(['objectRef', 'objectLabel', 'revision', 'receipt'].filter(key => definition[key as keyof Definition] !== undefined).map(key => [key, definition[key as keyof Definition]])),
  };
}
export function describeCapabilities(module: Record<string, unknown>): NoteExecutableContract {
  const model = noteDefinition(module.note);
  if (!model) throw new Error('This note requires ABI 4: export note = defineNote(...) with native collections');
  const contract: NoteExecutableContract = { schemaVersion: NOTE_ABI, actions: [], queries: [], events: [], model: {} };
  const collections = collectionSchemas(model.collections);
  if (collections.length) contract.model!.collections = Object.fromEntries(collections.map(item => [item.name, item.contract]));
  if (model.config) {
    const configSchema = schema(model.config.schema, 'input');
    contract.model!.config = {
      schema: configSchema,
      defaults: model.config.defaults as Record<string, JsonValue>,
      ...(model.config.scope ? { scope: model.config.scope } : {}),
      ...(model.config.localFields?.length ? { localFields: [...model.config.localFields] } : {}),
    };
  }
  if (model.bindingContracts) {
    contract.model!.bindings = freezeJson(model.bindingContracts);
  }
  if (model.records?.length) contract.records = freezeJson(model.records);
  if (model.resources?.length) contract.resources = freezeJson(model.resources);
  const update = model.update ?? { dataVersion: '1' };
  if (!update.dataVersion?.trim()) throw new Error('Invalid model data version');
  const checks = (update.checks ?? []).map(check => check.name);
  if (checks.some(name => !name?.trim()) || new Set(checks).size !== checks.length) throw new Error('Model checks require distinct names');
  contract.update = {
    dataVersion: update.dataVersion,
    checks,
    ...(typeof update.afterImport === 'function' ? { hasAfterImport: true } : {}),
  };
  const seen = new Set<object>();
  for (const [name, value] of Object.entries(module)) {
    const definition = capabilityDefinition(value);
    if (!definition) continue;
    if (definition.model !== module.note) throw new Error(`Capability ${name} belongs to another note`);
    if (seen.has(value as object)) throw new Error('An operation/event reference must have exactly one exported name');
    seen.add(value as object);
    names.set(value as object, name);
    if (definition.kind === 'event') {
      if (!definition.name || contract.events.some(event => event.name === definition.name)) throw new Error('Business events require unique declared names');
      contract.events.push(describe(definition.name, definition));
    } else if (definition.kind === 'query') contract.queries.push(describe(name, definition));
    else contract.actions.push(describe(name, definition));
  }
  for (const source of contract.records ?? []) if (source.query && !contract.queries.some(query=>query.name===source.query)) throw Error(`Unknown record routing query: ${source.query}`);
  if (module.triggers !== undefined) contract.triggers = triggerContracts(module.triggers, module.note);
  for (const key of ['actions', 'queries', 'events'] as const) contract[key].sort((a, b) => a.name.localeCompare(b.name));
  return contract;
}

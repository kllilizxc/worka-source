import { validateRecordRouting } from '../sdk/runtime/src/record-routing';
import { parseUpdateContract } from './updates/contract';
import { isDeepStrictEqual } from 'node:util';
import { capabilityValidator, isImmutableCapabilityJson, validateCapabilitySchema } from './runtime/capability-validation';
import { NOTE_ABI, type JsonValue, type NoteCapability, type NoteExecutableContract } from '@dsh-workbench/runtime/internal';
import type { NoteRecord } from './core/types';

const kinds = ['actions', 'queries', 'events'] as const;
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const namePattern = /^[A-Za-z][A-Za-z\d_.-]*$/;
const resourceRequest = (value: Record<string, unknown>) => Object.fromEntries(
  ['name', 'input', 'displayContract', 'retentionId'].filter(key => value[key] !== undefined).map(key => [key, value[key]]),
) as unknown as import('@dsh-workbench/runtime/internal').ResourceRequest;
// Identity belongs to an immutable publication, never merely to a note ID or
// codeVersion. Replacing/deleting a note (or dropping its store) releases it once
// existing readers finish; distinct stores cannot borrow each other's trust.
const publications = new WeakMap<object, NoteExecutableContract>();
const parsedContracts = new WeakSet<object>();

/** Freeze only the JSON clone owned by this parser, never a caller's object. */
function freezeContract<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freezeContract(child);
    Object.freeze(value);
  }
  return value;
}

/** Untrusted worker metadata is bounded, JSON-only, and committed with its code version. */
export function parseExecutableContract(value: unknown): NoteExecutableContract {
  if (record(value) && parsedContracts.has(value)) return value as unknown as NoteExecutableContract;
  const serialized = JSON.stringify(value);
  if (!serialized || Buffer.byteLength(serialized) > 1024 * 1024) throw new Error('Executable note contract exceeds 1 MiB');
  const clean: unknown = freezeContract(JSON.parse(serialized));
  if (!record(clean) || clean.schemaVersion !== NOTE_ABI) throw new Error(`Unsupported executable note contract ABI; use the current ABI ${NOTE_ABI} publication`);
  const result: NoteExecutableContract = { schemaVersion: NOTE_ABI, actions: [], queries: [], events: [] };
  for (const kind of kinds) {
    const entries = clean[kind];
    if (!Array.isArray(entries) || entries.length > 1000) throw new Error(`Invalid note contract ${kind}`);
    const names = new Set<string>();
    for (const entry of entries) {
      if (!record(entry) || typeof entry.name !== 'string' || !namePattern.test(entry.name) || names.has(entry.name)
        || !record(entry.outputSchema)
        || (kind !== 'events' && !record(entry.inputSchema))) throw new Error(`Invalid executable ${kind} definition`);
      if (entry.visibility !== undefined && entry.visibility !== 'private') throw new Error('Invalid capability visibility');
      if (entry.receipt !== undefined && !['none', 'idempotent', 'queryable'].includes(String(entry.receipt))) throw new Error('Invalid capability receipt');
      for (const key of ['objectRef', 'objectLabel', 'revision'] as const)
        if (entry[key] !== undefined && (typeof entry[key] !== 'string' || !entry[key].startsWith('/'))) throw new Error(`Invalid capability ${key}`);
      const settleMs = kind === 'events' ? entry.settleMs : undefined;
      if (settleMs !== undefined && (!entry.objectRef || typeof settleMs !== 'number'
        || !Number.isInteger(settleMs) || settleMs < 1 || settleMs > 60_000))
        throw new Error('Event settleMs must be an integer from 1 to 60000 and requires objectRef');
      validateCapabilitySchema(entry.outputSchema as import('@dsh-workbench/runtime/internal').JsonSchema);
      if (kind !== 'events') validateCapabilitySchema(entry.inputSchema as import('@dsh-workbench/runtime/internal').JsonSchema);
      if (kind !== 'events' && !(kind === 'queries' ? entry.executionKind === 'query' : entry.executionKind === 'mutation' || entry.executionKind === 'action')) throw new Error('Invalid operation execution kind');
      const requiresBindings = kind === 'actions' && entry.executionKind === 'action' && Array.isArray(entry.requiresBindings)
        ? entry.requiresBindings.filter((b): b is string => typeof b === 'string' && namePattern.test(b)).slice(0, 32)
        : undefined;
      names.add(entry.name);
      result[kind].push({ name: entry.name, description: typeof entry.description === 'string' && entry.description.trim() ? entry.description : entry.name,
        outputSchema: entry.outputSchema,
        ...(kind !== 'events' ? { inputSchema: entry.inputSchema, executionKind: entry.executionKind } : {}),
        ...(typeof settleMs === 'number' ? { settleMs } : {}),
        ...(requiresBindings?.length ? { requiresBindings } : {}),
        ...Object.fromEntries(['visibility', 'objectRef', 'objectLabel', 'revision', 'receipt'].filter(key => entry[key] !== undefined).map(key => [key, entry[key]])),
      } as NoteCapability);
    }
  }
  if (clean.model !== undefined) {
    if (!record(clean.model)) throw new Error('Invalid executable note model');
    result.model = {};
    if (clean.model.state !== undefined) throw new Error('ABI 4 does not support whole-note state');
    if (clean.model.collections !== undefined) {
      if (!record(clean.model.collections) || Object.keys(clean.model.collections).length > 32) throw new Error('Invalid native collections');
      result.model.collections = {};
      for (const [name, declaration] of Object.entries(clean.model.collections)) {
        if (!/^[A-Za-z][A-Za-z\d_-]*$/.test(name) || !record(declaration) || !record(declaration.schema)
          || declaration.schema.type !== 'object' || !record(declaration.schema.properties) || 'id' in declaration.schema.properties)
          throw new Error('Native collections require object schemas with a system-owned id');
        const properties = declaration.schema.properties;
        const indexes = declaration.indexes;
        if (indexes !== undefined && (!Array.isArray(indexes) || indexes.length > 16 || indexes.some(fields => !Array.isArray(fields) || !fields.length || fields.length > 8
          || new Set(fields).size !== fields.length || fields.some(field => typeof field !== 'string' || !Object.hasOwn(properties as object, field)))))
          throw new Error('Invalid collection indexes');
        const scope = declaration.scope;
        if (scope !== undefined && scope !== 'content' && scope !== 'cache' && scope !== 'derived') throw new Error('Invalid collection scope');
        const defaults = declaration.defaults;
        if (defaults !== undefined && (!record(defaults) || Object.keys(defaults).length > 64)) throw new Error('Invalid collection defaults');
        validateCapabilitySchema(declaration.schema as import('@dsh-workbench/runtime/internal').JsonSchema);
        result.model.collections[name] = {
          schema: declaration.schema as import('@dsh-workbench/runtime/internal').JsonSchema,
          ...(indexes ? { indexes: indexes as string[][] } : {}),
          ...(scope ? { scope } : {}),
          ...(defaults ? { defaults: defaults as Record<string, import('@dsh-workbench/runtime/internal').JsonObject> } : {}),
        };
      }
    }
    if (clean.model.config !== undefined) {
      const config = clean.model.config;
      if (!record(config) || !record(config.schema) || config.schema.type !== 'object' || !record(config.defaults)
        || !capabilityValidator({ ...config.schema, required: [] })(config.defaults)) throw new Error('Invalid executable model config defaults');
      if (config.scope !== undefined && config.scope !== 'portable' && config.scope !== 'local') throw new Error('Invalid executable model config scope');
      if (config.localFields !== undefined && (!Array.isArray(config.localFields) || config.localFields.length > 128
        || config.localFields.some(f => typeof f !== 'string' || !f.trim()))) throw new Error('Invalid executable model config localFields');
      validateCapabilitySchema(config.schema as import('@dsh-workbench/runtime/internal').JsonSchema);
      result.model.config = {
        schema: config.schema as import('@dsh-workbench/runtime/internal').JsonSchema,
        defaults: config.defaults as import('@dsh-workbench/runtime/internal').JsonObject,
        ...(config.scope ? { scope: config.scope } : {}),
        ...(Array.isArray(config.localFields) && config.localFields.length ? { localFields: [...new Set(config.localFields as string[])] } : {}),
      };
    }
    if (clean.model.bindings !== undefined) {
      if (!record(clean.model.bindings) || Object.keys(clean.model.bindings).length > 32) throw new Error('Invalid model bindings');
      const parsedBindings: Record<string, import('@dsh-workbench/runtime/internal').BindingContract> = {};
      for (const [bName, bDef] of Object.entries(clean.model.bindings)) {
        if (!/^[A-Za-z][A-Za-z\d_-]*$/.test(bName) || bName === 'connections' || !record(bDef) || typeof bDef.kind !== 'string') {
          throw new Error(`Invalid model binding: ${bName}`);
        }
        const optional = bDef.optional === true ? { optional: true } : {};
        const description = typeof bDef.description === 'string' && bDef.description.trim() ? { description: bDef.description.trim().slice(0, 300) } : {};
        if (bDef.kind === 'path') {
          if (bDef.targetKind !== 'file' && bDef.targetKind !== 'dir') throw new Error(`Invalid path binding targetKind: ${bName}`);
          const landmarks = Array.isArray(bDef.landmarks) ? bDef.landmarks.filter((x): x is string => typeof x === 'string' && !!x.trim()).slice(0, 16) : undefined;
          parsedBindings[bName] = {
            kind: 'path',
            targetKind: bDef.targetKind,
            ...(landmarks?.length ? { landmarks } : {}),
            ...(bDef.multiple === true ? { multiple: true } : {}),
            ...optional,
            ...description,
          };
        } else if (bDef.kind === 'note') {
          parsedBindings[bName] = {
            kind: 'note',
            ...(typeof bDef.interface === 'string' && bDef.interface.trim() ? { interface: bDef.interface.trim() } : {}),
            ...(bDef.multiple === true ? { multiple: true } : {}),
            ...optional,
            ...description,
          };
        } else if (bDef.kind === 'secret') {
          if (typeof bDef.credentialRef !== 'string' || !bDef.credentialRef.trim()) throw new Error(`Invalid secret binding: ${bName}`);
          parsedBindings[bName] = { kind: 'secret', credentialRef: bDef.credentialRef.trim(), ...optional, ...description };
        } else if (bDef.kind === 'service') {
          if (typeof bDef.service !== 'string' || !/^[a-z][a-z0-9-]*$/.test(bDef.service)) throw new Error(`Invalid service binding: ${bName}`);
          parsedBindings[bName] = {
            kind: 'service',
            service: bDef.service,
            ...(typeof bDef.statusResource === 'string' && bDef.statusResource.trim() ? { statusResource: bDef.statusResource.trim() } : {}),
            ...(typeof bDef.connection === 'string' && bDef.connection.trim() ? { connection: bDef.connection.trim() } : {}),
            ...optional,
            ...description,
          };
        } else {
          throw new Error(`Unsupported binding kind on ${bName}: ${String(bDef.kind)}`);
        }
      }
      if (Object.keys(parsedBindings).length) result.model.bindings = parsedBindings;
    }
  }
  if (clean.records !== undefined) {
    result.records = validateRecordRouting(clean.records);
    for (const source of result.records) {
      if (source.collection && !result.model?.collections?.[source.collection] || source.query && !result.queries.some(query => query.name === source.query)) throw Error('Unknown record routing source');
    }
  }
  if (clean.update !== undefined) result.update = parseUpdateContract(clean.update);
  if (clean.background !== undefined) throw new Error('ABI 4 uses host-owned triggers');
  if (clean.resources !== undefined) {
    if (!Array.isArray(clean.resources) || clean.resources.length > 32 || clean.resources.some(resource => !record(resource) || typeof resource.name !== 'string' || !resource.name.trim())) throw new Error('Invalid resource declarations');
    result.resources = clean.resources.map(resource => resourceRequest(resource as Record<string, unknown>));
  }
  if (clean.triggers !== undefined) {
    if (!Array.isArray(clean.triggers) || clean.triggers.length > 32) throw new Error('Invalid triggers');
    const ids = new Set<string>();
    result.triggers = clean.triggers.map(entry => {
      if (!record(entry) || typeof entry.id !== 'string' || !/^[A-Za-z][A-Za-z0-9_.-]{0,127}$/.test(entry.id) || ids.has(entry.id)
        || !record(entry.on) || !record(entry.target)) throw new Error('Invalid trigger');
      ids.add(entry.id);
      const reference = entry.target;
      const target = result.actions.find(operation => operation.name === reference.name && operation.executionKind === reference.kind);
      if (!target) throw new Error('Trigger references an undeclared operation');
      const on = entry.on;
      let source: {noteId: string} | {resource: import('@dsh-workbench/runtime/internal').ResourceRequest} | undefined;
      if (on.type === 'interval') {
        if (!Number.isSafeInteger(on.everyMs) || (on.everyMs as number) < 1) throw new Error('Invalid trigger interval');
      } else if (on.type === 'event') {
        if (!record(on.source) || typeof on.name !== 'string' || !on.name.trim() || entry.input !== undefined) throw new Error('Invalid event trigger');
        const hasNote = Object.hasOwn(on.source, 'noteId');
        const hasResource = Object.hasOwn(on.source, 'resource');
        if (hasNote === hasResource || hasNote && (typeof on.source.noteId !== 'string' || !on.source.noteId)
          || hasResource && (!record(on.source.resource) || typeof on.source.resource.name !== 'string')) throw new Error('Invalid event trigger');
        if (hasNote) source = {noteId: on.source.noteId as string};
        else {
          const resource = on.source.resource as Record<string, unknown>;
          source = {resource: resourceRequest(resource)};
        }
      } else if (on.type !== 'install') throw new Error('Unsupported trigger source');
      if (on.type !== 'event' && !capabilityValidator(target.inputSchema!)(entry.input ?? {})) throw new Error('Invalid trigger input');
      const cleanOn = on.type === 'interval' ? {type: 'interval' as const, everyMs: on.everyMs as number}
        : on.type === 'event' ? {type: 'event' as const, source: source!, name: on.name as string}
          : {type: 'install' as const};
      return {id: entry.id, on: cleanOn, target: {kind: target.executionKind as 'mutation' | 'action', name: target.name},
        ...(entry.input === undefined ? {} : {input: entry.input as import('@dsh-workbench/runtime/internal').JsonValue})};
    });
  }
  if (!result.update) throw new Error('ABI 4 requires a data version');
  freezeContract(result);
  parsedContracts.add(result);
  return result;
}

export function activeExecutableContract(note: Pick<NoteRecord, 'codeVersion'> & Record<string, unknown>): NoteExecutableContract | undefined {
  const stored = note.capabilityContract;
  if (!record(stored) || stored.codeVersion !== (note.codeVersion ?? null)) return;
  const existing = publications.get(stored);
  if (existing) return existing;
  const contract = parseExecutableContract(stored);
  // CoreStore deeply freezes published JSON and shares unchanged subtrees.
  // Mutable/shallow-frozen callers keep the full validation path on every read.
  if (isImmutableCapabilityJson(stored)) publications.set(stored, contract);
  return contract;
}

/** Read-only projections and discovery degrade an incompatible stored contract instead of crashing the whole desktop. */
export function readableExecutableContract(note: Pick<NoteRecord, 'codeVersion'> & Record<string, unknown>): NoteExecutableContract | undefined {
  try { return activeExecutableContract(note); }
  catch { return undefined; }
}

/** Read only the update invariants from an older publication, without making it runnable. */
export function outdatedPublicationBaseline(note: Pick<NoteRecord, 'codeVersion'> & Record<string, unknown>) {
  const stored = note.capabilityContract;
  if (!record(stored) || !note.codeVersion || stored.codeVersion !== note.codeVersion
    || typeof stored.schemaVersion !== 'number' || !Number.isSafeInteger(stored.schemaVersion)
    || stored.schemaVersion <= 0 || stored.schemaVersion >= NOTE_ABI) return;
  const names = (entries: unknown) => {
    if (!Array.isArray(entries) || entries.length > 1000) return;
    const values = entries.flatMap(entry => record(entry) && typeof entry.name === 'string'
      && namePattern.test(entry.name) ? [{ name: entry.name }] : []);
    if (values.length === entries.length && new Set(values.map(entry => entry.name)).size === values.length) return values;
  };
  const actions = names(stored.actions), queries = names(stored.queries);
  if (!actions || !queries) return;
  try {
    const update = parseUpdateContract(stored.update);
    if (update) return { actions, queries, update };
  } catch { return; }
}

export function isIdempotentNoteAction(
  note: (Pick<NoteRecord, 'codeVersion'> & Record<string, unknown>) | undefined,
  actionName: string,
): boolean {
  if (!note) return false;
  const capability = readableExecutableContract(note)?.actions.find(item => item.name === actionName);
  return capability?.receipt === 'idempotent';
}

export function hasStoredModelContract(note: Pick<NoteRecord, 'codeVersion'> & Record<string, unknown>): boolean {
  const contract = readableExecutableContract(note);
  if (contract) return contract.model !== undefined;
  const stored = note.capabilityContract;
  return record(stored) && stored.codeVersion === (note.codeVersion ?? null) && record(stored.model);
}

// Compare only execution semantics. Schema traversal is limited to schema-valued
// keywords: business values in defaults/const/enum keep every field and array order.
function executionSchema(value: JsonValue): JsonValue {
  if (Array.isArray(value)) return value.map(executionSchema);
  if (!record(value)) return value;
  const { title, description, examples, $comment, ...schema } = value;
  if (Array.isArray(schema.required)) schema.required = [...schema.required].sort();
  for (const key of ['properties', 'patternProperties', '$defs', 'definitions', 'dependentSchemas']) {
    if (record(schema[key])) schema[key] = Object.fromEntries(Object.entries(schema[key]).map(([name, child]) => [name, executionSchema(child as JsonValue)]));
  }
  for (const key of ['additionalProperties', 'unevaluatedProperties', 'propertyNames', 'items', 'prefixItems', 'additionalItems', 'unevaluatedItems', 'contains', 'allOf', 'anyOf', 'oneOf', 'not', 'if', 'then', 'else'])
    if (schema[key] !== undefined) schema[key] = executionSchema(schema[key] as JsonValue);
  return schema as JsonValue;
}

function executionContract(contract: NoteExecutableContract) {
  const capability = ({ description, inputSchema, outputSchema, ...item }: NoteCapability) => ({ ...item,
    ...(inputSchema ? { inputSchema: executionSchema(inputSchema) } : {}), ...(outputSchema ? { outputSchema: executionSchema(outputSchema) } : {}) });
  return { ...contract,
    ...Object.fromEntries(kinds.map(kind => [kind, contract[kind].map(capability).sort((a, b) => a.name.localeCompare(b.name))])),
    ...(contract.model ? { model: {
      ...(contract.model.collections ? { collections: Object.fromEntries(Object.entries(contract.model.collections).map(([name, collection]) => [name, { ...collection, schema: executionSchema(collection.schema) }])) } : {}),
      ...(contract.model.config ? { config: { schema: executionSchema(contract.model.config.schema), defaults: contract.model.config.defaults } } : {}),
      ...(contract.model.bindings ? { bindings: contract.model.bindings } : {}),
    } } : {}),
  };
}

/** Saved permissions, trigger routing and model data must still describe this worker. */
export function sameExecutableContract(left: NoteExecutableContract, right: NoteExecutableContract): boolean {
  return isDeepStrictEqual(executionContract(left), executionContract(right));
}

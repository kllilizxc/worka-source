import Ajv2020, { type ErrorObject, type ValidateFunction } from 'ajv/dist/2020.js';
import type { AnyValidateFunction } from 'ajv/dist/types/index.js';
import addFormats from 'ajv-formats';
import type { JsonSchema } from '@dsh-workbench/runtime/internal';

// Publication-owned schemas keep their validators only while the schema is live.
// The bounded content cache still serves short-lived, mutable schema inputs.
// Preserve Ajv's untyped legacy async result: those schemas resolve to data, not a boolean.
type CapabilityValidator = ((data: unknown, context?: Parameters<ValidateFunction>[1]) => boolean | Promise<any>)
  & { readonly errors?: ErrorObject[] | null };
type Validator = { validate: CapabilityValidator; compile(): AnyValidateFunction };
const ownedValidators = new WeakMap<JsonSchema, Validator>();
const validators = new Map<string, Validator>();
const MAX_VALIDATORS = 128;
// Ajv.removeSchema releases the registry, but not its code-generation scope.
// Reuse one current compiler for a bounded batch rather than retain every
// historical validator forever or mutate Ajv's private code-generation state.
// Skip the optional code optimizer, not schema or payload validation.
function createCompiler() {
  const ajv = new Ajv2020({ strict: false, strictSchema: true, strictNumbers: true, allErrors: false, validateFormats: true, code: { optimize: 0 } });
  addFormats(ajv);
  // removeSchema() preserves meta-schema objects but also removes their URI aliases.
  const metaAliases = Object.fromEntries(Object.entries(ajv.refs).filter(([, value]) => typeof value === 'string'));
  return { ajv, metaAliases, compilations: 0 };
}
let compiler = createCompiler();
const immutableJson = new WeakSet<object>();

/** A shallow freeze is not an immutable publication; accessors are not JSON. */
export function isImmutableCapabilityJson(value: unknown, visiting = new WeakSet<object>()): boolean {
  if (value === null || typeof value !== 'object') return value === null
    || typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number' && Number.isFinite(value);
  if (immutableJson.has(value)) return true;
  if (!Object.isFrozen(value) || visiting.has(value) || Object.getOwnPropertySymbols(value).length) return false;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== (Array.isArray(value) ? Array.prototype : Object.prototype) && prototype !== null) return false;
  visiting.add(value);
  const immutable = Object.values(Object.getOwnPropertyDescriptors(value)).every(property =>
    'value' in property && isImmutableCapabilityJson(property.value, visiting));
  visiting.delete(value);
  if (immutable) immutableJson.add(value);
  return immutable;
}
/** Consume the worker's generated JSON Schema; never import authored note code. */
export function capabilityValidator(schema: JsonSchema): CapabilityValidator {
  return validator(schema).validate;
}

/** Publication admission still rejects invalid schemas before trusting a worker. */
export function validateCapabilitySchema(schema: JsonSchema): void {
  validator(schema).compile();
}

function validator(schema: JsonSchema): Validator {
  const owned = ownedValidators.get(schema);
  if (owned) return owned;
  const immutable = isImmutableCapabilityJson(schema);
  const key = JSON.stringify(schema);
  const existing = validators.get(key);
  if (existing) {
    if (immutable) ownedValidators.set(schema, existing);
    return existing;
  }
  // Snapshot before returning: a mutable input must not change a lazy validator,
  // including schema arrays Ajv retains for large enums.
  const snapshot = immutable ? schema : JSON.parse(key) as JsonSchema;
  let compiled: AnyValidateFunction | undefined;
  const compile = () => {
    if (compiled) return compiled;
    if (compiler.compilations >= MAX_VALIDATORS) compiler = createCompiler();
    const current = compiler;
    current.compilations++; // Failed schemas also occupy Ajv's code-generation scope.
    try {
      return compiled = current.ajv.compile(snapshot);
    } finally {
      // Each contract is self-contained, as with the former per-schema compiler.
      // Drop roots AND nested $id/$anchor registrations, even after an exception:
      // a later contract must never resolve another publication's schema by ID.
      current.ajv.removeSchema();
      Object.assign(current.ajv.refs, current.metaAliases);
    }
  };
  const validate: CapabilityValidator = (data, context) => compile()(data, context);
  Object.defineProperty(validate, 'errors', { get: () => compiled?.errors });
  const entry = { validate, compile };
  if (validators.size >= MAX_VALIDATORS) validators.delete(validators.keys().next().value!);
  validators.set(key, entry);
  if (immutable) ownedValidators.set(schema, entry);
  return entry;
}

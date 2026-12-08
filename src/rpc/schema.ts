/** Small browser-safe validators. Parsed types, rather than casts, form the RPC input contract. */
import type { JsonValue } from '@dsh-workbench/runtime/internal';
import type { JsonValue as ReadonlyJsonValue } from '../core/types';

export interface Schema<T> { parse(value: unknown, path?: string): T; readonly usage?: string; readonly optional?: boolean }
/** Generated alongside validation; opaque external validators are never guessed. */
export const describeSchema = (value: Schema<unknown>): string => value.usage ?? 'value';
export type Infer<S> = S extends Schema<infer T> ? T : never;
type Shape = Record<string, Schema<unknown>>;
type ObjectValue<S extends Shape> =
  { [K in keyof S as undefined extends Infer<S[K]> ? never : K]: Infer<S[K]> } &
  { [K in keyof S as undefined extends Infer<S[K]> ? K : never]?: Infer<S[K]> };
export class RpcInputError extends Error {
  readonly code = 'invalid-request';
  constructor(readonly path: string, readonly expected: string) { super(`${path} ${expected}`); }
}
function fail(path: string, expected: string): never { throw new RpcInputError(path, expected); }
const schema = <T>(parse: (value: unknown, path: string) => T, usage = 'JSON'): Schema<T> => ({ parse: (value, path = 'input') => parse(value, path), usage });
export const string = schema<string>((value, path) => typeof value === 'string' ? value : fail(path, '需要文本'), 'string');
export const text = schema<string>((value, path) => typeof value === 'string' && value.trim() ? value : fail(path, '需要非空文本'), 'nonempty string');
export const number = schema<number>((value, path) => typeof value === 'number' && Number.isFinite(value) ? value : fail(path, '需要有限数值'), 'number');
export const boolean = schema<boolean>((value, path) => typeof value === 'boolean' ? value : fail(path, '需要布尔值'), 'boolean');
export const literal = <const T extends string | number | boolean | null>(expected: T): Schema<T> => schema((value, path) => value === expected ? expected : fail(path, `需要 ${JSON.stringify(expected)}`), JSON.stringify(expected));
export const optional = <T>(inner: Schema<T>): Schema<T | undefined> => ({ ...schema((value, path) => value === undefined ? undefined : inner.parse(value, path), describeSchema(inner)), optional: true });
export const array = <T>(inner: Schema<T>): Schema<T[]> => schema((value, path) => {
  if (!Array.isArray(value)) return fail(path, '需要数组');
  return value.map((item, index) => inner.parse(item, `${path}[${index}]`));
}, `Array<${describeSchema(inner)}>`);
export function object<const S extends Shape>(shape: S): Schema<ObjectValue<S>> {
  const accepted = Object.keys(shape);
  return schema((value, path) => {
    if (!isObject(value)) return fail(path, '需要对象');
    for (const key of Object.keys(value)) if (!Object.hasOwn(shape, key))
      fail(`${path}.${key}`, `是不支持的字段（支持字段：${accepted.length ? accepted.join(', ') : 'none'}）`);
    const result: Record<string, unknown> = {};
    for (const key of accepted) {
      const parsed = shape[key]!.parse(Object.hasOwn(value, key) ? value[key] : undefined, `${path}.${key}`);
      if (parsed !== undefined) Object.defineProperty(result, key, { value: parsed, enumerable: true, writable: true, configurable: true });
    }
    // Every key above was checked with its own schema, including required keys.
    return result as ObjectValue<S>;
  }, `{${Object.entries(shape).map(([key, value]) => `${key}${value.optional ? '?' : ''}: ${describeSchema(value)}`).join(', ')}}`);
}
export function record<T>(inner: Schema<T>): Schema<Record<string, T>> {
  return schema((value, path) => {
    if (!isObject(value)) return fail(path, '需要对象');
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, inner.parse(item, `${path}.${key}`)]));
  }, `Record<string, ${describeSchema(inner)}>`);
}
export function union<const S extends readonly Schema<unknown>[]>(...choices: S): Schema<Infer<S[number]>> {
  const usage = choices.map(describeSchema).join(' | ');
  const oneOf = choices.map(choice => {
    const desc = describeSchema(choice);
    return desc.startsWith('"') && desc.endsWith('"') ? String(JSON.parse(desc)) : desc;
  }).join(' | ');
  return schema((value, path) => {
    for (const choice of choices) {
      try { return choice.parse(value, path) as Infer<S[number]>; }
      catch (error) {
        if (!(error instanceof RpcInputError)) throw error;
      }
    }
    return fail(path, `must be one of: ${oneOf}`);
  }, usage);
}
export function refine<T>(inner: Schema<T>, test: (value: T) => boolean, message: string): Schema<T> {
  return schema((value, path) => { const parsed = inner.parse(value, path); return test(parsed) ? parsed : fail(path, message); }, `${describeSchema(inner)} (${message})`);
}
export const positive = refine(number, value => value > 0, '需要正数');
export const integer = refine(number, value => Number.isSafeInteger(value) && value >= 0, '需要非负整数');
export const positiveInteger = refine(number, value => Number.isSafeInteger(value) && value > 0, '需要正整数');
function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value) && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}
export const wireJson: Schema<JsonValue> = schema((value, path) => {
  const seen = new Set<object>();
  function visit(item: unknown, at: string, depth: number): JsonValue {
    if (depth > 100) return fail(at, 'JSON 嵌套过深');
    if (item === null || typeof item === 'string' || typeof item === 'boolean') return item;
    if (typeof item === 'number') return number.parse(item, at);
    if (!item || typeof item !== 'object') return fail(at, '需要 JSON 值');
    if (seen.has(item)) return fail(at, 'JSON 不允许循环引用');
    seen.add(item);
    try {
      if (Array.isArray(item)) return item.map((entry, index) => visit(entry, `${at}[${index}]`, depth + 1));
      if (!isObject(item)) return fail(at, '需要 JSON 对象');
      return Object.fromEntries(Object.entries(item).map(([key, entry]) => [key, visit(entry, `${at}.${key}`, depth + 1)]));
    } finally { seen.delete(item); }
  }
  return visit(value, path, 0);
});

/** Durable JSON accepts readonly data; parsing still produces checked ordinary wire values. */
export const json: Schema<ReadonlyJsonValue> = wireJson;

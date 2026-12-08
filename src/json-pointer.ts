import type { JsonValue } from './core/types';
/** Read one value at a JSON Pointer; an empty pointer selects the root. */
export function pointer(value: JsonValue, path: string): JsonValue;
export function pointer(value: unknown, path: string): unknown;
export function pointer(value: unknown, path: string): unknown {
  if (!path) return value;
  if (!path.startsWith('/')) throw new Error('状态 path 使用 JSON Pointer，例如 /findings');
  for (const token of path.slice(1).split('/').map(p => p.replace(/~1/g, '/').replace(/~0/g, '~'))) {
    if (!value || typeof value !== 'object' || !Object.hasOwn(value, token)) throw new Error(`状态位置不存在：${path}`);
    value = (value as Record<string, unknown>)[token];
  }
  return value;
}

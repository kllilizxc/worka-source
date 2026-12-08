import type { JsonValue } from './types';

export function assertJson(value: unknown): asserts value is JsonValue {
  const seen = new Set<object>();
  const invalid = () => { throw new Error('Note data must be finite, plain JSON'); };
  const visit = (part: unknown): void => {
    if (part === null || typeof part === 'string' || typeof part === 'boolean' || typeof part === 'number' && Number.isFinite(part)) return;
    if (!part || typeof part !== 'object') return invalid();
    const array = Array.isArray(part), prototype = Object.getPrototypeOf(part);
    if (prototype !== (array ? Array.prototype : Object.prototype) && prototype !== null) return invalid();
    if (Object.getOwnPropertySymbols(part).length) return invalid();
    if (seen.has(part)) throw new Error('Note data cannot contain cycles');
    const properties = Object.getOwnPropertyDescriptors(part);
    const toJSON = Object.hasOwn(properties, 'toJSON') ? properties.toJSON : prototype && Object.getOwnPropertyDescriptor(prototype, 'toJSON');
    if (toJSON && (!Object.hasOwn(toJSON, 'value') || typeof toJSON.value === 'function')) return invalid();
    seen.add(part);
    if (array) {
      // Object.values skips holes; JSON would instead manufacture null entries.
      for (let index = 0; index < part.length; index++) {
        const key = String(index);
        const property = Object.hasOwn(properties, key) ? properties[key] : undefined;
        if (!property || !Object.hasOwn(property, 'value')) return invalid();
        visit(property.value);
      }
    }
    for (const [key, property] of Object.entries(properties)) {
      if (array) {
        if (key === 'length') continue;
        if (!/^(0|[1-9]\d*)$/.test(key) || Number(key) >= part.length) return invalid();
        continue;
      }
      // JSON drops hidden fields and symbol keys, so neither is a wire value.
      if (!property.enumerable || !Object.hasOwn(property, 'value')) return invalid();
      // Optional object fields already travel as omitted fields. Array entries
      // and a top-level value never get this exception.
      if (property.value !== undefined) visit(property.value);
    }
    seen.delete(part);
  };
  visit(value);
}

export function freezeJson<T>(value: T): T {
  assertJson(value);
  const copy = structuredClone(value);
  const freeze = (part: unknown): void => {
    if (part && typeof part === 'object' && !Object.isFrozen(part)) {
      Object.values(part).forEach(freeze);
      Object.freeze(part);
    }
  };
  freeze(copy);
  return copy;
}

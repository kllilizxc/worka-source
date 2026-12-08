/** Internal composition brand, shared across bundles; it grants no runtime authority. */
export const NOTE_RUNTIME_SCOPE: unique symbol = Symbol.for('worka.note-runtime-capabilities');
export interface NoteRuntimeScope { readonly [NOTE_RUNTIME_SCOPE]: true }

/** Copy only named capabilities. Methods retain their receiver, never an application container. */
export function capabilities<T extends object, const Keys extends readonly (keyof T)[]>(source: T, keys: Keys): Readonly<Pick<T, Keys[number]>> {
  const result: Partial<Pick<T, Keys[number]>> = {};
  for (const key of keys) {
    const value = source[key];
    (result as Record<keyof T, unknown>)[key] = typeof value === 'function' ? (...args: unknown[]) => (source[key] as Function).apply(source, args) : value;
  }
  return Object.freeze(result) as Readonly<Pick<T, Keys[number]>>;
}

/** Materialize a domain facade, preserving only explicitly supplied late-slot descriptors. */
export function ownCapabilities<T extends object, const Keys extends readonly (keyof T)[]>(source: T, keys: Keys): Readonly<Pick<T, Keys[number]>> {
  const result = {};
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(source, key);
    Object.defineProperty(result, key, descriptor?.get
      ? { enumerable: true, get: descriptor.get }
      : { enumerable: true, value: source[key] });
  }
  return Object.freeze(result) as Readonly<Pick<T, Keys[number]>>;
}

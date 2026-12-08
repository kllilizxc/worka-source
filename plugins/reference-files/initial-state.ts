import { resolve } from 'node:path';
import type { JsonValue } from '../../src/core/types';

/** Portable links to the host memory reader; template values never contain local paths. */
export function resolveReferenceInitialState(initial: JsonValue, dataRoot: string, packageRoot: string): JsonValue {
  if (!initial || typeof initial !== "object" || Array.isArray(initial)) return initial;
  const state = structuredClone(initial) as Record<string, JsonValue>;
  if (!Array.isArray(state.resources)) return state;
  state.resources = (state.resources as readonly JsonValue[]).map(value => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return value;
    const resource = value as Record<string, JsonValue>;
    if (resource.path === "worka:design") {
      const root = resolve(dataRoot, "design");
      return { ...resource, path: resolve(root, "index.md"), root, linkBase: root };
    }
    if (resource.path === "worka:memory") {
      const root = resolve(dataRoot, "memory");
      return { ...resource, path: resolve(root, "core.md"), root, linkBase: root };
    }
    if (resource.path === "worka:memory-example")
      return { ...resource, path: resolve(packageRoot, "templates/reference-note/memory-example.md") };
    return resource;
  });
  return state;
}

/**
 * Structural differences between two JSON values, so one side of a process
 * boundary can send only what changed. Values are plain JSON (objects, arrays,
 * primitives). Identical references are skipped without descending, which makes
 * diffs between two frozen store versions proportional to what changed.
 */

/** Set `value` at `path`, or remove the property at `path` when `remove` is set. The empty path replaces the root. */
export type JsonOp = { readonly path: readonly (string | number)[]; readonly value?: unknown; readonly remove?: true };

export function diffJson(before: unknown, after: unknown): JsonOp[] {
  const ops: JsonOp[] = [];
  walk(before, after, [], ops);
  return ops;
}

function walk(before: unknown, after: unknown, path: (string | number)[], ops: JsonOp[]): void {
  if (before === after) return;
  const beforeObject = plainObject(before), afterObject = plainObject(after);
  if (beforeObject && afterObject) {
    for (const key of Object.keys(after as object)) {
      const next = (after as Record<string, unknown>)[key];
      if (Object.hasOwn(before as object, key)) walk((before as Record<string, unknown>)[key], next, [...path, key], ops);
      else ops.push({ path: [...path, key], value: next });
    }
    for (const key of Object.keys(before as object)) if (!Object.hasOwn(after as object, key)) ops.push({ path: [...path, key], remove: true });
    return;
  }
  // Arrays usually grow at the end (feedback, histories): diff the common prefix, send the tail.
  if (Array.isArray(before) && Array.isArray(after) && after.length >= before.length) {
    for (let index = 0; index < before.length; index++) walk(before[index], after[index], [...path, index], ops);
    for (let index = before.length; index < after.length; index++) ops.push({ path: [...path, index], value: after[index] });
    return;
  }
  if (!beforeObject && !afterObject && !Array.isArray(before) && !Array.isArray(after) && Object.is(before, after)) return;
  ops.push({ path, value: after });
}

/** Apply operations without touching `base`: containers along each path are copied once, everything else is shared. */
export function applyOps<T>(base: T, ops: readonly JsonOp[]): T {
  let root: unknown = base;
  const copied = new WeakSet<object>();
  const own = (value: unknown): Record<string | number, unknown> => {
    if (Array.isArray(value)) { if (copied.has(value)) return value as never; const copy = value.slice(); copied.add(copy); return copy as never; }
    if (plainObject(value)) { if (copied.has(value as object)) return value as never; const copy = { ...(value as object) }; copied.add(copy); return copy as never; }
    throw new Error('状态差异与当前内容不一致');
  };
  for (const op of ops) {
    if (op.path.length === 0) { root = op.value; continue; }
    root = own(root);
    let container = root as Record<string | number, unknown>;
    for (let index = 0; index < op.path.length - 1; index++) {
      const key = op.path[index]!;
      const child = own(container[key]);
      container[key] = child;
      container = child;
    }
    const last = op.path[op.path.length - 1]!;
    if (op.remove) delete container[last];
    else container[last] = op.value;
  }
  return root as T;
}

function plainObject(value: unknown): boolean {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

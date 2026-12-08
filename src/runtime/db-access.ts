import type { DbHost } from "@dsh-workbench/runtime/internal";

/**
 * The note's private database over capability calls. `update` reads, runs `fn`
 * and writes against the read revision, running `fn` again when the record
 * changed in between.
 */
export function dbAccess(call: <T>(method: string, input: Record<string, unknown>) => Promise<T>): DbHost {
  const read = async <T>(key: string) => (await call<{ value: T; revision: string } | undefined>("db.read", { key }))?.value;
  return {
    read,
    write: async (key, value) => { await call("db.write", { key, value }); },
    update: async <T>(key: string, fn: (current: T | undefined) => T | Promise<T>) => {
      for (let attempt = 1; ; attempt++) {
        const current = await call<{ value: T; revision: string } | undefined>("db.read", { key });
        const before = current && JSON.stringify(current.value);
        const next = await fn(current?.value);
        // Callbacks may mutate and return the same object. Only an unchanged
        // serialized value is a true no-op; reference identity alone is unsafe.
        if (current && Object.is(next, current.value) && JSON.stringify(next) === before) return next;
        try {
          await call("db.write", { key, value: next, baseRevision: current?.revision ?? null });
          return next;
        } catch (error) {
          if (attempt >= 8 || !/revision/i.test(String((error as { code?: unknown })?.code ?? "") + String((error as Error)?.message ?? ""))) throw error;
        }
      }
    },
    delete: key => call<boolean>("db.delete", { key }),
    list: (prefix, options) => call("db.list", { prefix: prefix ?? "", ...(options ? { options } : {}) }),
    stats: (prefix, options) => call("db.stats", { prefix: prefix ?? "", ...(options ? { options } : {}) }),
  };
}

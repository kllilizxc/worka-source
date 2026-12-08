import { isDeepStrictEqual } from 'node:util';
type Manifest = { version?: string; dependencies?: Record<string, string>; peerDependencies?: Record<string, string>; peerDependenciesMeta?: unknown };
type RuntimeLock = { packages?: Record<string, Manifest> };
const same = (a: unknown, b: unknown) => isDeepStrictEqual(a ?? {}, b ?? {});

/** Diagnose the local file dependency before touching the prepared runtime.
 * This is not a resolver or a way to suppress npm's strict peer checks. */
export function runtimeLockDifferences(plugin: Manifest, runtime: Manifest, lock: RuntimeLock): string[] {
  const differences: string[] = [];
  const root = lock.packages?.[''];
  const worka = lock.packages?.worka;
  if (!root || !same(root.dependencies, runtime.dependencies)) differences.push('runtime dependencies');
  if (!worka) return [...differences, 'Worka file-dependency snapshot'];
  if (worka.version !== plugin.version) differences.push('Worka version');
  for (const field of ['dependencies', 'peerDependencies', 'peerDependenciesMeta'] as const) {
    // Compare owned keys rather than serialized object order.
    const left = worka[field] ?? {}, right = plugin[field] ?? {};
    if (!same(left, right)) differences.push(`Worka ${field}`);
  }
  for (const [name, version] of Object.entries(plugin.dependencies ?? {})) {
    if (!/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(version)) continue;
    const resolved = lock.packages?.[`worka/node_modules/${name}`] ?? lock.packages?.[`node_modules/${name}`];
    if (resolved?.version !== version) differences.push(`resolved ${name}@${version}`);
  }
  return differences;
}

export function assertRuntimeLock(plugin: Manifest, runtime: Manifest, lock: RuntimeLock): void {
  const differences = runtimeLockDifferences(plugin, runtime, lock);
  if (differences.length) throw new Error(`Desktop runtime lock is stale (${differences.join(', ')}). Regenerate it with this Worka manifest and compatible provider packages using strict peer checks. A verified local runtimePackages override may be used for a private candidate; do not bypass peer checks.`);
}

/** Match both selected versions and verified archive bytes before bundling. */
export function assertRuntimeBinaryLock(
  lock: Record<string, { version: string; sha256: string }>,
  actual: Record<string, { version: string; sha256: string }>,
): void {
  const keys = Object.keys(lock);
  if (!keys.includes('bun')) throw new Error('Runtime binary lock mismatch (bun)');
  for (const name of keys) {
    if (!lock[name] || !actual[name] || lock[name].version !== actual[name].version
      || !/^[a-f0-9]{64}$/.test(lock[name].sha256) || lock[name].sha256 !== actual[name].sha256)
      throw new Error(`Runtime binary lock mismatch (${name})`);
  }
}

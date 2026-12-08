/** Startup policy belongs to the application, not to individual plugins. */
import type { BootManifest } from './manifest.ts'

export interface ClientBootPolicy {
  /** Entries needed by this application, independent of optional enhancements. */
  readonly required: readonly string[]
  /** Load only the required dependency closure until the page is reloaded. */
  readonly basicMode?: boolean
  /** Standalone entries omitted unless another allowed entry depends on them. */
  readonly excluded?: readonly string[]
}

function expandDependencyClosure(manifest: BootManifest, seeds: Iterable<string>): Set<string> {
  const rows = new Map(manifest.modules.map(row => [row.id, row]))
  const selected = new Set(seeds)
  const pending = [...selected]
  for (let index = 0; index < pending.length; index++) {
    const row = rows.get(pending[index]!)
    if (row === undefined) continue
    for (const request of [...row.inject, ...row.external]) {
      const id = request.endsWith('/client') ? request.slice(0, -7) : request
      // Platform seed imports are not entries and are owned by the shell.
      if (!rows.has(id) || selected.has(id)) continue
      selected.add(id)
      pending.push(id)
    }
  }
  return selected
}

/** Include both service and code dependencies without inventing an activation order. */
export function requiredEntryIds(manifest: BootManifest, policy?: ClientBootPolicy): Set<string> {
  if (policy === undefined) return new Set(manifest.plugins.map(row => row.id))
  return expandDependencyClosure(manifest, policy.required)
}

/** Optional reconciliation excludes standalone admin/settings pages unless transitively required by an active plugin. */
export function allowedEntryIds(manifest: BootManifest, policy?: ClientBootPolicy): Set<string> {
  if (policy === undefined || !policy.excluded?.length) return new Set(manifest.plugins.map(row => row.id))
  const excluded = new Set(policy.excluded)
  const seeds = new Set(policy.required)
  for (const row of manifest.plugins) {
    if (!excluded.has(row.id)) seeds.add(row.id)
  }
  return expandDependencyClosure(manifest, seeds)
}

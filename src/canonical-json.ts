/** Stable JSON for local approval fingerprints. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, current) => current && typeof current === 'object' && !Array.isArray(current)
    ? Object.fromEntries(Object.keys(current).sort().filter(key => current[key] !== undefined).map(key => [key, current[key]]))
    : current) ?? 'null';
}

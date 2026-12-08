export function applyPatch<T extends object>(
  current: T,
  patch: Partial<T>,
  extra: Partial<T> = {},
): T {
  const next = { ...current, ...patch, ...extra } as T
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) delete (next as Record<string, unknown>)[key]
  }
  return next
}

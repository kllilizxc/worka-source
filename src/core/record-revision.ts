/** Preserve ordered revisions inside one durable record; unrelated records are never comparable. */
export function nextRecordRevision(previous: string | undefined, now: number, sequence: number): string {
  const timestamp = Math.max(0, Math.trunc(now))
  if (previous !== undefined) {
    const numeric = Number(previous)
    if (Number.isSafeInteger(numeric) && numeric >= 0) return String(numeric + 1)
    const tuple = /^(\d+)-(\d+)$/u.exec(previous)
    // Same-record order is a durable fact, including a clock rollback or a
    // restart that resets the host's sequence inside the same millisecond.
    if (tuple && Number(tuple[1]) >= timestamp) {
      return `${tuple[1]}-${Math.max(sequence, Number(tuple[2]) + 1)}`
    }
  }
  return `${timestamp}-${sequence}`
}

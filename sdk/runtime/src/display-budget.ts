/** Shared managed-display JSON policy; these bounds do not estimate heap usage. */
export const DISPLAY_JSON_BYTES = 1024 * 1024;
const ENVELOPE_RESERVE_BYTES = 2048;
/** Existing outer HTTP/SSE envelope allowance, also used for custom test limits. */
export function displaySnapshotBytes(jsonBytes = DISPLAY_JSON_BYTES): number {
  return jsonBytes - Math.min(ENVELOPE_RESERVE_BYTES, Math.floor(jsonBytes / 4));
}
/** Conservative default: leave the same allowance for resource snapshot identity. */
export function defaultQueryPageBytes(): number {
  return displaySnapshotBytes(displaySnapshotBytes());
}

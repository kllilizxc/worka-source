/** Binary uploads do not pass through the JSON/base64 RPC body limit. */
export const DESKTOP_ARCHIVE_MAX_BYTES = 512 * 1024 * 1024;
export const DESKTOP_ARCHIVE_MAX_EXPANDED_BYTES = 512 * 1024 * 1024;
export const DESKTOP_ARCHIVE_MAX_ENTRIES = 50_000;
export const DESKTOP_ARCHIVE_REQUEST_ID = /^[\w-]{1,100}$/;

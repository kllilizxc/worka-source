/** Shared wire identity grammar; validating an ID never grants file access. */
export const NOTE_FILE_ID_PATTERN = /^note-file:[a-f0-9]{64}$/;

export const NOTE_FILE_MAX_BYTES = 20 * 1024 * 1024;

/** Base64 payload plus the RPC envelope, shared by browser and worker transports. */
export const NOTE_FILE_MAX_WIRE_BYTES = Math.ceil(NOTE_FILE_MAX_BYTES / 3) * 4 + 1024 * 1024;

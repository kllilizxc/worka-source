/**
 * Pure failure classification shared by the host and the execution worker.
 *
 * It must stay dependency free: the execution worker imports it to stamp a
 * fingerprint on every failed row, so failures written by any code path can be
 * grouped into one card.
 */
import { sha256 as runtimeSha256 } from '@dsh-workbench/runtime';
import type { RunRepairability } from '@dsh-workbench/runtime/internal';

export interface FailureClassification {
  repairable: RunRepairability;
  normalizedError: string;
  /** The raw message, trimmed of transport prefixes. */
  message: string;
  name: string;
  code?: string;
  status?: number;
}

export function errorHttpStatus(error: unknown): number | undefined {
  const record = error as { status?: unknown; failure?: { status?: unknown } } | undefined;
  const status = record?.failure?.status ?? record?.status;
  return typeof status === 'number' && Number.isInteger(status) && status >= 400 && status <= 599 ? status : undefined;
}

function errorParts(error: unknown): Pick<FailureClassification, 'name' | 'message' | 'code' | 'status'> {
  if (error && typeof error === 'object') {
    const record = error as { name?: unknown; message?: unknown; code?: unknown };
    const message = typeof record.message === 'string' ? record.message : String(error);
    const status = errorHttpStatus(error);
    return { name: typeof record.name === 'string' ? record.name : 'Error', message, ...(typeof record.code === 'string' ? { code: record.code } : {}), ...(status !== undefined ? { status } : {}) };
  }
  return { name: 'Error', message: String(error ?? '') };
}

/** Strip numbers, ids and absolute paths so repeats of one problem collapse. */
export function normalizeError(message: string): string {
  return message
    .replace(/^(?:RpcError|Error|TypeError):\s*/i, '')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<id>')
    .replace(/\b[0-9a-f]{16,}\b/gi, '<id>')
    .replace(/(?:[A-Za-z]:)?(?:\/[\w.@+-]+){2,}\/?/g, '<path>')
    .replace(/\d+/g, '<n>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 512);
}

export function classifyFailure(error: unknown, hint?: RunRepairability): FailureClassification {
  const parts = errorParts(error);
  const { name, code } = parts;
  const clean = parts.message.replace(/^RpcError:\s*/, '');
  let repairable: RunRepairability;
  // An error that classified itself (for example a dependency install diagnostic) is not guessed again.
  const own = error && typeof error === 'object' ? (error as { repairable?: unknown }).repairable : undefined;
  if (hint) repairable = hint;
  else if (own === 'retryable' || own === 'diagnose' || own === 'manual') repairable = own;
  else if (name === 'CommandValidationError' || name === 'OperationRejectedError' || code === 'command-invalid-request' || code === 'operation-rejected') repairable = 'manual';
  else repairable = 'diagnose';
  return { ...parts, repairable, normalizedError: normalizeError(clean), message: clean };
}

export function sha256(text: string): string {
  return runtimeSha256(text);
}

/** Fingerprint for runs that are not connection deliveries. */
export function runFingerprint(input: { noteId?: string | null; kind: string; error: string }): string {
  return sha256([input.noteId ?? '', input.kind, normalizeError(input.error)].join('\n'));
}

/** Fingerprint for connection deliveries; mirrors the repair protocol's hash. */
export function connectionFingerprint(input: { connectionId: string; owner?: string; stage: string; error?: string; diagnostics?: string }): string {
  return sha256([input.connectionId, input.owner ?? '', input.stage, input.error ?? '', input.diagnostics ?? ''].join('\n'));
}

/**
 * Group fingerprint for a failed run. Connection deliveries hash the
 * connection, stage and normalized error (the delivery owner is left out so
 * one broken link is one card, not one card per delegation); other runs hash
 * note, kind and normalized error.
 */
export function failureFingerprint(input: { connectionId?: string | null; noteId?: string | null; kind: string; stage?: string; error: string }): string {
  return input.connectionId
    ? connectionFingerprint({ connectionId: input.connectionId, stage: input.stage ?? 'action', error: normalizeError(input.error) })
    : runFingerprint({ noteId: input.noteId, kind: input.kind, error: input.error });
}

/** Redact tokens, keys, credentials, and HTML bodies from error messages exported under includeText, and cap length. */
export function sanitizeUsageErrorText(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  if (/<(?:!doctype\s+html|html|head|body)\b/i.test(raw)) {
    const status = /\b([45]\d{2})\b/.exec(raw)?.[1];
    return status ? `HTTP ${status} (HTML body omitted)` : 'HTML body omitted';
  }
  const cleaned = raw
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/\b(?:sk|pk|rk|ak|ghp|gho|github_pat|xoxb|xoxp)[-_][A-Za-z0-9_-]{8,}\b/g, '[REDACTED]')
    .replace(/([a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:)[^@\s/]+@/gi, '$1[REDACTED]@')
    .replace(/\b(api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|password|passwd|secret|token|authorization|cookie)\s*([=:]\s*["']?)[^\s"',;})\]&]+/gi, '$1$2[REDACTED]')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return undefined;
  const points = [...cleaned];
  return points.length <= 240 ? cleaned : points.slice(0, 239).join('') + '…';
}

const nativeClasses: Record<string, string> = Object.freeze({
  RATE_LIMIT: 'rate-limit', QUOTA: 'quota', ACCOUNT_QUOTA: 'quota',
  TIMEOUT: 'timeout', ETIMEDOUT: 'timeout',
  TRANSPORT: 'transport', ECONNRESET: 'transport', ECONNREFUSED: 'transport', STREAM_CLOSED: 'transport',
  SERVER: 'provider-server', MALFORMED_RESPONSE: 'provider-server', EMPTY_RESPONSE: 'provider-server',
  AUTH: 'auth', UNAUTHORIZED: 'auth', INVALID_API_KEY: 'auth', INVALID_CREDENTIAL: 'auth',
  MISSING_CREDENTIAL: 'auth', ACCOUNT_SIGNED_OUT: 'auth', TOKEN_EXPIRED: 'auth', SESSION_EXPIRED: 'auth', FORBIDDEN: 'forbidden',
  CONTEXT_LENGTH: 'context-length', CONTEXT_LENGTH_EXCEEDED: 'context-length', CONTEXT_WINDOW_EXCEEDED: 'context-length',
  INVALID_REQUEST: 'invalid-request', BAD_REQUEST: 'invalid-request', NO_ADAPTER: 'invalid-request', UNKNOWN_MODEL: 'invalid-request',
  UNSUPPORTED_REASONING_EFFORT: 'invalid-request', INVALID_PREPARED_CALL: 'invalid-request', IMAGE_OFFLOAD_REQUIRED: 'invalid-request',
  UNSUPPORTED_OPTION: 'invalid-request', INVALID_REPLAY_STATE: 'invalid-request',
  CODEX_INVALID_REQUEST: 'invalid-request', CODEX_IMAGE_INPUT_INVALID: 'invalid-request', CODEX_IMAGE_TYPE_UNSUPPORTED: 'invalid-request',
  TOOL_ERROR: 'tool', TOOL_ACTIVATION_FAILED: 'tool', ENOENT: 'tool', EACCES: 'tool', EPERM: 'tool', EIO: 'tool', ENOSPC: 'tool',
  LOCAL_STORAGE_BUSY: 'storage-busy', SQLITE_BUSY: 'storage-busy', EBUSY: 'storage-busy',
  CODEX_THREAD_ACTIVE_WRITER: 'concurrency', ACTIVE_WRITER: 'concurrency', SESSION_BUSY: 'concurrency', CODEX_THREAD_BUSY: 'relay-busy',
  CODEX_THREAD_RESUME_FAILED: 'relay-routing', CODEX_REBIND_REQUIRED: 'relay-routing',
  CODEX_APP_SERVER_EXITED: 'transport', CODEX_APP_SERVER_NOT_RUNNING: 'transport', CODEX_APP_SERVER_CONNECTION_FAILED: 'transport',
  CODEX_APP_SERVER_TIMEOUT: 'timeout',
  WORKA_UPDATE_IN_PROGRESS: 'update-in-progress', WORKA_CONTEXT_UNAVAILABLE: 'context-unavailable',
  'execution-capacity': 'storage-capacity', 'execution-receipt-capacity': 'storage-capacity',
  ABORTED: 'cancelled', CANCELED: 'cancelled', ERR_CANCELED: 'cancelled', CANCELLED: 'cancelled',
  HOST_SHUTDOWN: 'host-shutdown', INTERRUPTED: 'host-shutdown',
  HTTP_401: 'auth', HTTP_403: 'forbidden', HTTP_408: 'timeout', HTTP_504: 'timeout', HTTP_429: 'rate-limit',
  HTTP_500: 'provider-server', HTTP_502: 'provider-server', HTTP_503: 'provider-server',
  HTTP_400: 'invalid-request', HTTP_404: 'invalid-request', HTTP_422: 'invalid-request',
});

export function nativeErrorClass(code: unknown, status?: unknown, message?: unknown): string {
  if (typeof code === 'string' && Object.hasOwn(nativeClasses, code)) return nativeClasses[code]!;
  if (status === 401) return 'auth';
  if (status === 403) return 'forbidden';
  if (status === 408 || status === 504) return 'timeout';
  if (status === 429) return 'rate-limit';
  if (typeof status === 'number' && Number.isInteger(status) && status >= 500 && status <= 599) return 'provider-server';
  if (typeof status === 'number' && Number.isInteger(status) && status >= 400 && status <= 499) return 'invalid-request';
  return classifyKnownHostErrorMessage(message)?.errorClass ?? 'unknown';
}

export function isCodexRebindRequired(code: unknown, message?: unknown): boolean {
  if (code === 'CODEX_REBIND_REQUIRED') return true;
  return typeof message === 'string'
    && /could not establish a safe Codex child binding|Relay did not create a replacement Codex Thread/i.test(message);
}

/** Fall back only for upstream boundaries that still emit unstructured errors. */
export function classifyKnownHostErrorMessage(message: unknown): { errorClass: string; phase: string } | undefined {
  if (typeof message !== 'string' || !message) return undefined;
  if (/\b403\s+Forbidden\b|\bHTTP\s403\b/i.test(message))
    return { errorClass: 'forbidden', phase: 'model-request' };
  if (/workspace routing discovery failed/i.test(message) || isCodexRebindRequired(undefined, message))
    return { errorClass: 'relay-routing', phase: 'model-request' };
  if (/database is locked/i.test(message))
    return { errorClass: 'storage-busy', phase: 'pre-step' };
  if (/has no provider\/model/i.test(message))
    return { errorClass: 'invalid-request', phase: 'prepare-request' };
  if (/prompt variable/i.test(message))
    return { errorClass: 'invalid-request', phase: 'pre-step' };
  if (/agent loop is not active|owner disposed|setup aborted|creation aborted/i.test(message))
    return { errorClass: 'host-shutdown', phase: 'host' };
  return undefined;
}

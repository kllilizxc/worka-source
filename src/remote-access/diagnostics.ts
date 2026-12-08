/** Fixed diagnostic vocabulary only. Never retain or print raw child output,
 * error messages/stacks, request data, paths, arguments, or environment values. */
const stages = new Set(['prepare-directory', 'read-identity', 'listen', 'tunnel', 'gateway', 'probe', 'live', 'health-probe', 'cleanup', 'spawn', 'process-rejected', 'process-exit', 'exited-before-registration', 'registration-timeout', 'registration-rejected', 'invalid-registration', 'stdout-stream', 'stderr-stream', 'wait-for-exit']);
const names = new Set(['Error', 'TypeError', 'RangeError', 'SyntaxError', 'AbortError', 'AggregateError', 'SubprocessExecutableNotFoundError', 'TunnelProcessError', 'RelayEnrollmentError']);
const codes = new Set(['ENOENT', 'EACCES', 'EPERM', 'ENOEXEC', 'EADDRINUSE', 'ECONNREFUSED', 'ECONNRESET', 'EPIPE', 'EAGAIN', 'ENOTDIR', 'EBADF', 'EMFILE', 'ENFILE', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'ERR_INVALID_ARG_TYPE', 'ERR_INVALID_ARG_VALUE', 'ERR_INVALID_URL', 'ERR_MODULE_NOT_FOUND', 'MODULE_NOT_FOUND', 'ERR_DLOPEN_FAILED', 'CERT_HAS_EXPIRED', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'ERR_TLS_CERT_ALTNAME_INVALID', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_SOCKET', 'ABORT_ERR', 'unavailable', 'rejected', 'rate-limited', 'invalid-protocol', 'invalid-state', 'enrollment-required']);
const classes = new Set(['none', 'timeout', 'tls', 'dns', 'permission', 'missing-file', 'connection-refused', 'connection-lost', 'provider-contract', 'runtime-panic', 'other']);
const childEvents = new Set(['registration-rejected', 'tunnel-stopped', 'relay-error', 'stderr-error']);
const pick = (value: unknown, allowed: Set<string>) => typeof value === 'string' && allowed.has(value) ? value : 'other';

export function remoteErrorFacts(value: unknown) {
  const error = value && typeof value === 'object' ? value as Record<string, unknown> : {};
  const cause = error.cause && typeof error.cause === 'object' ? error.cause as Record<string, unknown> : {};
  const message = typeof value === 'string' ? value : typeof error.message === 'string' ? error.message : '';
  const errorClass = /timeout|deadline exceeded/i.test(message) ? 'timeout'
    : /certificate|x509|unknown authority|tls handshake/i.test(message) ? 'tls'
    : /no such host|\bdns\b|lookup .*failed/i.test(message) ? 'dns'
    : /permission denied|operation not permitted/i.test(message) ? 'permission'
    : /no such file|not found/i.test(message) ? 'missing-file'
    : /connection refused/i.test(message) ? 'connection-refused'
    : /connection reset|broken pipe|unexpected eof/i.test(message) || [error.code,cause.code].some(code=>['ECONNRESET','EPIPE','UND_ERR_SOCKET'].includes(String(code))) ? 'connection-lost'
    : /is not a function|is not callable|cannot read properties/i.test(message) ? 'provider-contract'
    : /panic:|fatal error:/i.test(message) ? 'runtime-panic' : message ? 'other' : 'none';
  return { errorName: pick(error.name, names), errorCode: pick(error.code, codes), causeCode: pick(cause.code, codes), errorClass };
}
export type RemoteErrorFacts = ReturnType<typeof remoteErrorFacts>;
interface Details {
  transport?: 'udp' | 'https'; framing?:'length-v1'; attempt?:number; elapsedMs?:number; registered?: boolean; stdout?: boolean; stderr?: boolean;
  exitCode?: number | null; signal?: string | null; streamReason?: string;
  childEvent?: string; childStatus?: number; childError?: RemoteErrorFacts;
}

/** One bounded record per failure boundary, not a raw-output logger. Logging
 * cannot interrupt cleanup, cancellation, or the normal registration parser. */
export function reportRemoteFailure(stage: string, error?: unknown, details: Details = {}) {
  try {
    const child = details.childError;
    console.warn('[worka-remote]', JSON.stringify({
      stage: pick(stage, stages), ...remoteErrorFacts(error),
      ...(details.transport === 'udp' || details.transport === 'https' ? { transport: details.transport } : {}),
      ...(details.framing==='length-v1'?{framing:details.framing}:{}),
      ...(Number.isInteger(details.attempt) && Number(details.attempt)>=1 && Number(details.attempt)<=7 ? {attempt:details.attempt} : {}),
      ...(Number.isFinite(details.elapsedMs) && Number(details.elapsedMs)>=0 && Number(details.elapsedMs)<=86_400_000 ? {elapsedMs:Math.round(details.elapsedMs!)} : {}),
      ...(typeof details.registered === 'boolean' ? { registered: details.registered } : {}),
      ...(typeof details.stdout === 'boolean' ? { stdout: details.stdout } : {}),
      ...(typeof details.stderr === 'boolean' ? { stderr: details.stderr } : {}),
      ...(details.exitCode !== undefined ? { exitCode: Number.isInteger(details.exitCode) && Number(details.exitCode) >= 0 && Number(details.exitCode) <= 255 ? details.exitCode : null } : {}),
      ...(details.signal !== undefined ? { signal: pick(details.signal, new Set(['SIGTERM', 'SIGKILL', 'SIGABRT', 'SIGSEGV', 'SIGINT', 'SIGHUP'])) } : {}),
      ...(details.streamReason ? { streamReason: pick(details.streamReason, new Set(['missing', 'read-error', 'line-too-large'])) } : {}),
      ...(details.childEvent ? { childEvent: pick(details.childEvent, childEvents) } : {}),
      ...(Number.isInteger(details.childStatus) && Number(details.childStatus) >= 100 && Number(details.childStatus) <= 599 ? { childStatus: details.childStatus } : {}),
      ...(child ? { childError: { errorName: pick(child.errorName, names), errorCode: pick(child.errorCode, codes), causeCode: pick(child.causeCode, codes), errorClass: pick(child.errorClass, classes) } } : {}),
    }));
  } catch { /* Diagnostics must not alter the connection lifecycle. */ }
}

/** Successful capability negotiation is separate from registration and failures.
 * The caller emits at most once per known mode for this managed process. */
export function reportCarrierFraming(framing:unknown) {
  if(framing!=='length-v1')return;
  try {console.info('[worka-remote]',JSON.stringify({stage:'relay-carrier',transport:'https',framing}));}
  catch { /* Diagnostic sinks cannot change transport readiness or cleanup. */ }
}

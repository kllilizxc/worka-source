/**
 * Closed registry of Worka-owned structured tool failure codes.
 * This surface intentionally does not accept arbitrary provider/plugin strings.
 *
 * Sources:
 *  - src/http/api-error.ts and status-error.ts
 *  - src/core/store-errors.ts, src/core/execution-errors.ts
 *  - src/resources/command-request.ts, display-limits.ts
 *  - src/runtime/rpc.ts
 *  - sdk/runtime/src/operation-error.ts, command-outcome-error.ts
 *
 * The tool feedback boundary and usage-history projector share this registry.
 * Plugin-provided codes outside it are never promoted to diagnostic facts.
 */
export const WORKBENCH_ERROR_CODES = new Set([
  'invalid-request', 'internal-error', 'not-found', 'closed',
  'desktop-extension-incompatible',
  'revision-conflict', 'command-invalid-request', 'operation-rejected',
  'display-capacity', 'json-limit', 'resource_json_limit', 'collection-stale',
  'unknown-method', 'model-selection-unavailable', 'internal-trigger', 'agent-budget-exhausted',
  'execution-store-error', 'execution-id-reuse', 'execution-revision-conflict', 'execution-capacity', 'execution-budget',
  'step-outcome-unknown', 'step-host-unsupported', 'command-outcome',
  'transport-closed', 'peer-closed', 'request-timeout', 'message-too-large', 'frame-too-large', 'method-not-found',
  'unauthorized', 'forbidden', 'expired', 'protocol-mismatch', 'conflict',
  'capacity', 'unavailable', 'invalid-input',
  'WORKA_UPDATE_IN_PROGRESS',
  'outcome_unknown', 'outcome-unknown', 'not-started',
  // apiError constructs an explicitly bounded http-<status> code for HttpError.
  ...[400, 401, 403, 404, 405, 408, 409, 410, 412, 413, 422, 429, 500, 502, 503, 504]
    .map(status => 'http-' + status),
]);

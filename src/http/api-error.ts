import { CoreRecordNotFoundError, RevisionConflictError } from '../core/store-errors';
import { RpcInputError } from '../rpc/schema';
import { RpcError } from '../runtime/rpc';
import { DisplayCapacityError } from '../resources/display-limits';
import { JsonLimitError } from '../resources/bounded-json';
import { CommandValidationError } from '../resources/command-request';
import { isOperationRejectedError } from '@dsh-workbench/runtime/internal';
import { remoteHttpStatus } from '../remote-access/api';
import { RemoteAccessError } from '../../sdk/remote-access/src';
import { HttpError } from './status-error';
import { OwnerDesktopInputError } from '../mobile-access/owner-desktops';
import { DesktopExtensionCompatibilityError } from '../desktop-extension-errors';

export function apiError(cause: unknown, servingAsset = false) {
  const reply = (status: number, code: string, message: string) => ({ status, body: { ok: false, error: { code, message } } });
  if (cause instanceof Error && (cause.name === 'SessionPersistenceCorruptionError'
    || cause.name === 'SessionQueryError' && 'code' in cause && cause.code === 'SESSION_QUERY_CORRUPT_SESSION')) {
    console.error('Session history is unavailable', cause);
    return reply(409, 'session-history-corrupt', 'This conversation history cannot be read safely. Its original data has been retained.');
  }
  if (cause instanceof HttpError) return reply(cause.status, cause.code ?? `http-${cause.status}`, cause.message);
  if (cause instanceof DesktopExtensionCompatibilityError)
    return {status:409, body:{ok:false, error:{code:cause.code, message:cause.message, details:cause.details}}};
  if (cause instanceof RevisionConflictError) return reply(409, cause.code, cause.message);
  if (cause instanceof CoreRecordNotFoundError || (servingAsset && cause instanceof Error && 'code' in cause && (cause.code === 'ENOENT' || cause.code === 'ENOTDIR')))
    return reply(404, 'not-found', 'Resource not found');
  if (cause instanceof RemoteAccessError) return reply(remoteHttpStatus[cause.code], cause.code, cause.message);
  if (cause instanceof OwnerDesktopInputError || cause instanceof RpcInputError) return reply(400, 'invalid-request', cause.message);
  if (cause instanceof DisplayCapacityError) return reply(429, cause.code, cause.message);
  if (cause instanceof JsonLimitError) return reply(413, cause.code, cause.message);
  if (cause instanceof RpcError && (cause.code === 'message-too-large' || cause.code === 'frame-too-large'))
    return reply(413, cause.code, cause.message);
  if (cause instanceof CommandValidationError || isOperationRejectedError(cause)) return reply(400, cause.code, cause.message);
  // These RPC errors are authored for users. Transport and worker exceptions can carry private diagnostics.
  if (cause instanceof RpcError && cause.code && ['unknown-method', 'model-selection-unavailable', 'internal-trigger', 'agent-budget-exhausted'].includes(cause.code))
    return reply(400, cause.code, cause.message);
  console.error('Workbench request failed', cause);
  return reply(500, 'internal-error', 'Internal server error');
}

/** SessionQueryError classification tolerant of duplicate package copies. */

import { SessionQueryError } from '@deepseek-ai/dsh-session-query'

/**
 * The host runtime and this checkout can load distinct copies of
 * `@deepseek-ai/dsh-session-query`; identical versions still carry distinct
 * class identities, so `instanceof` misses errors built by the other copy.
 * Match the stable `code` carried by every copy instead.
 */
export function isSessionQueryError(error: unknown, code: string): boolean {
  if (error instanceof SessionQueryError) return error.code === code
  return typeof error === 'object' && error !== null
    && (error as { name?: unknown }).name === 'SessionQueryError'
    && (error as { code?: unknown }).code === code
}

/** Whether the error is a SessionQueryError of any code, across copies. */
export function isAnySessionQueryError(error: unknown): boolean {
  return error instanceof SessionQueryError
    || (typeof error === 'object' && error !== null
      && (error as { name?: unknown }).name === 'SessionQueryError')
}

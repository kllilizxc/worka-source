/**
 * Narrow, read-only compatibility for Relay Claude v0.2.4 activity rows in v3
 * Session generations.
 *
 * The pinned v3→v4 catalog only migrates released v3 events or unknown rows
 * explicitly marked ignorable. Relay Claude's adapter registered this event
 * with KNOWN_SESSION_EVENT_TYPES, then persisted it via Session.append(), which
 * could not set that marker. Its v1 payload records external Claude IDs and
 * printable activity details, not DSH event sequence references.
 *
 * After verifying that exact contract, admit it to the official opaque-event
 * migration: that migration namespaces the type to plugin:relay-claude/activity,
 * retains the payload and maps only the envelope seq. Neither the original
 * generation nor the unmodified current-format reader is changed.
 */
import { SessionFormatUnsupportedMigrationError } from '@deepseek-ai/dsh-session-format'
import type { SessionFormatRestore } from '@deepseek-ai/dsh-session-format'

const EVENT = 'relay-claude/activity'
const EVENT_KEYS = new Set(['type', 'seq', 'time', 'data'])
const DATA_KEYS = new Set(['version', 'claudeSessionId', 'turnId', 'itemId', 'phase', 'activity'])
const ACTIVITY_KEYS = new Set(['type', 'status', 'title', 'summary', 'input', 'output'])

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function onlyKeys(value: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  return Object.keys(value).every(key => allowed.has(key))
}

function nonempty(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

/**
 * Require the exact envelope and payload structure emitted by the audited
 * Relay Claude adapter. In particular, there must be no sourceEventSeqs or
 * surfaceOp: the official v3 opaque migration deliberately does not remap them.
 */
function isRelayClaudeV1Activity(row: Record<string, unknown>): boolean {
  if (!onlyKeys(row, EVENT_KEYS) || !record(row.data)) return false
  const data = row.data
  if (!onlyKeys(data, DATA_KEYS) || data.version !== 1
    || !nonempty(data.claudeSessionId) || !nonempty(data.turnId) || !nonempty(data.itemId)
    || (data.phase !== 'started' && data.phase !== 'completed')
    || !record(data.activity)) return false
  const activity = data.activity
  if (!onlyKeys(activity, ACTIVITY_KEYS)
    || !nonempty(activity.type) || !nonempty(activity.title)
    || (data.phase === 'started' ? activity.status !== 'running'
      : activity.status !== 'completed' && activity.status !== 'error')) return false
  return ['summary', 'input', 'output'].every(key =>
    activity[key] === undefined || typeof activity[key] === 'string')
}

/**
 * Wrap one v3 restore only. Already-ignorable events retain their preexisting
 * opaque handling. Every other unknown required event still reaches the exact
 * upstream migration refusal; malformed/new Relay payloads refuse explicitly.
 */
export function withV3RelayClaudeActivity(header: Record<string, unknown>, restore: SessionFormatRestore): SessionFormatRestore {
  if (header.version !== 3) return restore
  return {
    header: restore.header,
    decodeRow(row: unknown): void {
      if (!record(row) || row.type !== EVENT || row.ignorable === true) {
        restore.decodeRow(row)
        return
      }
      if (!isRelayClaudeV1Activity(row)) {
        throw new SessionFormatUnsupportedMigrationError(
          `unsupported format v3 ${EVENT} envelope/payload; expected Relay Claude v1 activity at seq ${String(row.seq)}`,
        )
      }
      // In-memory migration input only. The authoritative v3 JSONL remains byte-for-byte intact.
      restore.decodeRow({ ...row, ignorable: true })
    },
    finish: () => restore.finish(),
  }
}

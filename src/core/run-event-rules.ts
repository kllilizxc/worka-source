/**
 * Storage-level narration rules shared by the SQLite worker, the in-memory
 * store and the backfill script. They make the two run invariants mechanical:
 * every new run gets a seq 0 trigger in its admission transaction, and every
 * transition into a terminal status gets an outcome event, whichever code
 * path wrote the row. Callers that know better pass their own sentences.
 */
import { isRunTerminal, runText, type RunEvent, type RunEventDraft, type RunRepairability } from '@dsh-workbench/runtime/internal';
import { classifyFailure, failureFingerprint, nativeErrorClass } from '../failure-classification';

/** The only execution failure labels permitted in usage-history exports. */
export const EXECUTION_FAILURE_CLASSES = [
  'timeout', 'validation', 'rejected', 'state-conflict', 'missing-dependency',
  'permission', 'crash', 'model', 'transport', 'host-interrupted', 'outcome-unknown', 'input-required',
  'forbidden', 'relay-routing', 'relay-busy', 'update-in-progress', 'storage-capacity', 'context-unavailable',
  'rate-limit', 'quota', 'provider-server', 'auth', 'context-length', 'invalid-request', 'tool', 'storage-busy', 'concurrency', 'cancelled',
  'unknown',
] as const;

/** Locally classify documented error shapes; never return the supplied text. */
export function executionFailureClass(name: unknown, message: unknown, interrupted = false, status?: unknown, code?: unknown, httpStatus?: unknown): typeof EXECUTION_FAILURE_CLASSES[number] {
  if (interrupted) return 'host-interrupted';
  const known = nativeErrorClass(code, httpStatus, message);
  if (known !== 'unknown') {
    if (known === 'host-shutdown') return 'host-interrupted';
    return known as typeof EXECUTION_FAILURE_CLASSES[number];
  }
  const n = typeof name === 'string' ? name : '';
  const m = typeof message === 'string' ? message.toLowerCase() : '';
  if (n === 'TimeoutError' || /\b(?:etimedout|timed out|timeout)\b|超时/.test(m)) return 'timeout';
  if (n === 'OperationRejectedError') return 'rejected';
  if (['CommandValidationError','ValidationError'].includes(n) || /output failed validation|invalid|must be one of|unsupported field/.test(m)) return 'validation';
  if (['StateConflictError','RevisionConflictError'].includes(n) || /revision conflict/.test(m)) return 'state-conflict';
  if (n === 'DependencyNotFoundError' || /unknown resource:|not found|\benoent\b/.test(m)) return 'missing-dependency';
  if (n === 'PermissionError' || /\b(?:eacces|eperm)\b|permission denied/.test(m)) return 'permission';
  if (n === 'CrashError' || /worker exited|crashed/.test(m)) return 'crash';
  if (n === 'ModelError' || /inference (?:did not complete|unavailable)|all decision backends unavailable/.test(m)) return 'model';
  if (/\b(?:econnreset|econnrefused|enotfound|eai_again|stream_closed)\b/.test(m)) return 'transport';
  if (/the host stopped after dispatch started|宿主(?:重启|中断)|host interrupted/.test(m)) return 'host-interrupted';
  // These terminal states are authoritative even when the original error was
  // an untyped string. They describe why a person must inspect the run.
  if (status === 'ambiguous') return 'outcome-unknown';
  if (status === 'needs-input') return 'input-required';
  return 'unknown';
}

export interface RunNarration {
  readonly trigger?: RunEventDraft
  readonly outcome?: RunEventDraft
  /** Device that caused the write; stamped on derived sentences too. */
  readonly device?: string
}

interface MetaLike {
  readonly id?: unknown
  readonly kind?: unknown
  readonly status?: unknown
  readonly summary?: unknown
  readonly error?: unknown
  readonly noteId?: unknown
  readonly connectionId?: unknown
  readonly scheduleId?: unknown
  readonly sessionId?: unknown
  readonly dryRun?: unknown
  readonly fingerprint?: unknown
  readonly repairable?: unknown
  readonly failureStage?: unknown
  readonly scheduleName?: unknown
}

const KIND_LABEL: Record<string, string> = {
  schedule: '定时计划',
  action: '便笺动作',
  agent: '会话',
  subagent: '子任务',
  other: '后台任务',
}

const STATUS_LABEL: Record<string, string> = {
  completed: '完成',
  failed: '失败',
  cancelled: '已停止',
  ambiguous: '结果不明，需要核对',
  'needs-input': '等待你的输入',
  unknown: '结果未记录',
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

/**
 * A summary fit for a sentence. Some rows keep a JSON result in `summary`: its
 * `text`/`summary`/`message` first line is the sentence, anything else is dropped.
 */
export function summarySentence(value: unknown): string | undefined {
  const raw = text(value)
  if (!raw || !/^[[{]/.test(raw)) return raw
  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch { return undefined }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
  const record = parsed as Record<string, unknown>
  const inner = text(record.text) ?? text(record.summary) ?? text(record.message)
  return inner?.split('\n').map(line => line.replace(/^#+\s*/, '').trim()).find(Boolean)
}

/** Trigger sentence for a run nobody narrated. */
export function derivedTriggerText(meta: MetaLike): string {
  const kind = String(meta.kind ?? 'other')
  const summary = summarySentence(meta.summary)
  if (kind === 'schedule') return runText(`计划「${text(meta.scheduleName) ?? summary ?? '未命名'}」到点`)
  if (text(meta.connectionId) && summary) return runText(summary)
  if (kind === 'agent') return '会话发送了一条消息'
  return runText(`${KIND_LABEL[kind] ?? KIND_LABEL.other}启动${summary ? `：${summary}` : ''}`)
}

/** Outcome sentence for a terminal status nobody narrated. */
export function derivedOutcomeText(meta: MetaLike): string {
  const status = String(meta.status ?? 'unknown')
  if (status === 'completed') return runText(summarySentence(meta.summary) ?? '完成')
  if (status === 'failed' || status === 'ambiguous') {
    const error = text(meta.error)
    return runText(error ? `${STATUS_LABEL[status]}：${classifyFailure(error).message}` : STATUS_LABEL[status]!)
  }
  return STATUS_LABEL[status] ?? '结果未记录'
}

export function isFailureStatus(status: string): boolean {
  return status === 'failed' || status === 'ambiguous' || status === 'needs-input'
}

export const FAILURE_GROUP_PAGE_LIMIT = 500

/**
 * Metadata keys stamped on a row entering a failure status: a fingerprint and
 * repairability, so every failure groups into a card without the writer
 * knowing about cards.
 */
export function failureStamp(meta: MetaLike): { fingerprint: string; repairable: RunRepairability } | undefined {
  const status = String(meta.status ?? '')
  if (!isFailureStatus(status) || meta.dryRun === true) return undefined
  if (typeof meta.fingerprint === 'string' && meta.fingerprint) {
    return { fingerprint: meta.fingerprint, repairable: (meta.repairable as RunRepairability) ?? 'diagnose' }
  }
  const error = text(meta.error) ?? STATUS_LABEL[status] ?? status
  const classified = classifyFailure(error, typeof meta.repairable === 'string' ? meta.repairable as RunRepairability : status === 'ambiguous' ? 'manual' : status === 'needs-input' ? 'manual' : undefined)
  return {
    fingerprint: failureFingerprint({ connectionId: text(meta.connectionId), noteId: text(meta.noteId), kind: String(meta.kind ?? 'other'), stage: text(meta.failureStage), error }),
    repairable: classified.repairable,
  }
}

/** Events the store writes for one admission or status transition. */
export function transitionEvents(
  previousStatus: string | undefined,
  meta: MetaLike,
  narration: RunNarration | undefined,
  now: number,
): RunEventDraft[] {
  const events: RunEventDraft[] = []
  const status = String(meta.status ?? 'unknown')
  const withDevice = (draft: RunEventDraft): RunEventDraft => narration?.device && !draft.origin?.device ? { ...draft, origin: { ...draft.origin, device: narration.device } } : draft
  if (previousStatus === undefined) {
    events.push(normalizeDraft(withDevice(narration?.trigger ?? { stage: 'trigger', actor: 'engine', text: derivedTriggerText(meta) }), 'trigger', now))
  }
  const entered = isRunTerminal(status) && status !== previousStatus
  if (entered) {
    const stamp = failureStamp(meta)
    const fallback: RunEventDraft = {
      stage: 'outcome', actor: 'engine', text: derivedOutcomeText(meta),
      ...(stamp && text(meta.error) ? { evidence: { error: { name: 'Error', message: runText(String(meta.error)), fingerprint: stamp.fingerprint, repairable: stamp.repairable } } } : {}),
    }
    events.push(normalizeDraft(withDevice(narration?.outcome ?? fallback), 'outcome', now))
  } else if (narration?.outcome && previousStatus !== undefined && isRunTerminal(status)) {
    // An explicit outcome on an already terminal row is a correction; keep it.
    events.push(normalizeDraft(withDevice(narration.outcome), 'outcome', now))
  }
  return events
}

export function normalizeDraft(draft: RunEventDraft, stage: RunEventDraft['stage'], now: number): RunEventDraft {
  return {
    stage,
    actor: draft.actor ?? 'engine',
    text: runText(draft.text),
    ...(draft.evidence ? { evidence: draft.evidence } : {}),
    ...(draft.origin ? { origin: draft.origin } : {}),
    at: typeof draft.at === 'number' && Number.isFinite(draft.at) ? draft.at : now,
  }
}

/** Validate an event arriving over the worker wire. */
export function parseEventDraft(value: unknown): RunEventDraft {
  if (!value || typeof value !== 'object') throw new TypeError('run event must be an object')
  const draft = value as Record<string, unknown>
  const stage = draft.stage
  if (!['trigger', 'read', 'decide', 'act', 'outcome', 'next'].includes(String(stage))) throw new TypeError('invalid run event stage')
  const actor = ['engine', 'scheduler', 'host', 'action', 'model', 'user', 'daydream'].includes(String(draft.actor)) ? draft.actor as RunEvent['actor'] : 'engine'
  if (typeof draft.text !== 'string') throw new TypeError('run event text is required')
  return {
    stage: stage as RunEvent['stage'],
    actor,
    text: runText(draft.text),
    ...(draft.evidence && typeof draft.evidence === 'object' ? { evidence: draft.evidence as RunEvent['evidence'] } : {}),
    ...(draft.origin && typeof draft.origin === 'object' ? { origin: draft.origin as RunEvent['origin'] } : {}),
    ...(typeof draft.at === 'number' ? { at: draft.at } : {}),
  }
}

/**
 * "preview:<key>:<time>:<random>" (see PreviewManager.makeExecutionId; the key
 * may itself hold a colon) → the id prefix every attempt of that preview shares.
 */
export function previewTarget(id: string): string | undefined {
  if (!id.startsWith('preview:')) return undefined
  const parts = id.split(':')
  return parts.length >= 4 ? `${parts.slice(0, -2).join(':')}:` : undefined
}

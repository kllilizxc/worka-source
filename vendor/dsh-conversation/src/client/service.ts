import { en, type ConversationKey } from './locales';
import type { RestoredDraftProof } from './contract/input';
import { checkpointConversationDraft } from './stores';
import { browserTextDrafts } from './text-drafts';
import { nativeConnectionId, scopedDraftStorage } from './storage-scope';
import { bindAttachmentDraft, browserDraftAttachmentStorage, orderedDraftAttachmentStorage, DraftAttachmentConflictError } from './draft-attachments';
import { ComposerAdmissionRegistry, type ComposerAdmissionCapture } from './contract/admission';
/**
 * Scope-addressed conversation send, cancel, and history orchestration.
 *
 * Scope addressing rides the cordis Service tracker: property access through
 * `ctx.conversation` rebinds `this.ctx` to the caller's context, so methods
 * read the session tag with `scopeOf`. Mutable state must remain reachable
 * through one property read; assignment through the tracker proxy and `#`
 * private fields bypass that rebinding.
 */
import { Service } from '@deepseek-ai/cordis'
import type { Context } from '@deepseek-ai/cordis'
import { randomUUID } from '@deepseek-ai/dsh-util-crypto'
// Type-only imports: a plugin-to-plugin value import is a bundle purity
// error, so scope resolution goes through the sessions service (scopeOf
// method) instead of the standalone helper.
import type {
  ISessions, PendingSubmissionRetirement, SessionFace,
} from '@deepseek-ai/dsh-api-session-controller/client'
import type {} from '@deepseek-ai/dsh-client-file-upload/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { ImageMediaType } from '@deepseek-ai/dsh-attachment'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type {
  ComposerAttachment, ComposerFileAttachment, ComposerImageAttachment, DraftFileUpload,
} from './contract/slots.ts'
import type { QueueAction } from '@deepseek-ai/dsh-api-session-controller/types'
import type { MessageId } from '@deepseek-ai/dsh-llm/brand'
import type { ComposerBlocks } from './contract/composer-blocks.ts'
import type {
  DraftAttachmentId, DraftAttachmentSerializationResult, SessionInput, SessionInputResolver, SubmitAttachment, SubmitOutcome,
} from './contract/input.ts'
import type { InputSubmitMode } from './contract/composer-submission.ts'

/**
 * The outward conversation face (`ctx.conversation`): the scope-addressed
 * verbs and the input registry other plugins may reach — and exactly what a
 * test fake must supply.
 */
export interface IConversation {
  /** Translate module-owned error codes at the user-facing boundary. */
  message(error: unknown): string
  /** Read existing browser-owned attachment descriptors without uploading or sending. */
  resolveDraftAttachments(ids: readonly DraftAttachmentId[]): readonly ComposerAttachment[]
  resolveTextDraftConflict(sessionId: string, id: string, revision: string, action: 'restore' | 'discard'): Promise<void>
  attachmentDraftConflicts(sessionId: string): Promise<readonly { id: string; revision: string; names: string[] }[]>
  resolveAttachmentDraftConflict(sessionId: string, id: string, revision: string, action: 'restore' | 'discard'): Promise<void>
  markRestoredDraft(sessionId: string, requestId: string, proof: RestoredDraftProof): void
  settleRestoredDraft(sessionId: string, requestId: string, state: 'accepted' | 'failed'): Promise<void>
  checkpointDraft(sessionId: string): Promise<void>
  checkpointForSuspend(sessionId: string): Promise<void>
  resumeDraft(sessionId: string): void
  restoreSubmissionDraft(sessionId: string, text: string, attachments: readonly { id: string; kind: 'image' | 'file'; file: File }[]): Promise<void>
  hasContinuationDraftCandidate?(excludeSessionId: string): Promise<boolean>
  continueDraft(from: string, to: string, options?: { intermediate?: boolean }): Promise<void>
  /** Worka extension: register a session-scoped admission owner without replacing the editor. */
  readonly admissions: ComposerAdmissionRegistry
  /** The per-session input machine registry (SessionInputResolver face). */
  readonly input: SessionInputResolver
  /**
   * The per-session composer-block registry: how a plugin the composer
   * cannot import makes a session's input inert with its own reason.
   */
  readonly blocks: ComposerBlocks
  /**
   * Send a prompt into the caller scope's session (queued turn).
   * @param text - prompt text, sent verbatim as one text block.
   * @returns completion; business failures reject (and land in promptError).
   */
  send(text: string): Promise<void>
  /**
   * Apply one edit, remove, or Steer operation to a pending queue occurrence.
   * @param itemId - agent-owned inbox occurrence identity.
   * @param action - requested queue operation.
   * @returns completion; converged QueueDock races resolve, while other failures reject.
   */
  updateQueue(itemId: MessageId, action: QueueAction): Promise<void>
  /**
   * Cancel the scoped session's in-flight turn while preserving its pending Queue.
   * @returns completion; failures reject as in send.
   */
  cancel(): Promise<void>
  /**
   * Pull one older history page for the scoped session.
   * @returns completion of the page pull.
   */
  loadOlder(): Promise<void>
}

/** Create one browser-only image draft descriptor; only its id enters input state. */
function browserDraftAttachment(file: File): ComposerImageAttachment {
  return {
    kind: 'image',
    id: randomUUID() as DraftAttachmentId,
    previewUrl: URL.createObjectURL(file),
    file,
  }
}

/**
 * Fill the draft's intrinsic dimensions once the browser parses the image
 * header (a metadata read off the preview URL, not a full decode). Failures
 * and non-browser runtimes leave them absent — consumers size those images
 * from CSS constraints instead. The descriptors stay registry-owned; submit
 * reads the dimensions into an immutable echo snapshot, so this late write
 * does not require a store notification.
 */
function probeDimensions(attachment: ComposerImageAttachment): void {
  if (typeof Image !== 'function') return
  const probe = new Image()
  probe.onload = () => {
    attachment.width = probe.naturalWidth
    attachment.height = probe.naturalHeight
  }
  probe.src = attachment.previewUrl
}

/** Give the echo one paint opportunity without letting a throttled frame clock block admission. */
function nextPaint(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof requestAnimationFrame === 'function') {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        setTimeout(resolve, 0)
        return
      }
      let settled = false
      const finish = () => {
        if (settled) return
        settled = true
        clearTimeout(fallback)
        setTimeout(resolve, 0)
      }
      const fallback = setTimeout(finish, 100)
      requestAnimationFrame(finish)
    } else {
      setTimeout(resolve, 0)
    }
  })
}

/** Native canonical base64 of one browser image (FileReader data-URL encode; no main-thread byte loop). */
function base64ImageOf(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const url = reader.result as string
      resolve(url.slice(url.indexOf(',') + 1))
    }
    reader.onerror = () => {
      reject(reader.error ?? new Error('conversation: image read failed'))
    }
    reader.readAsDataURL(file)
  })
}

/** Unsupported browser-declared image type, localized by the UI boundary. */
export class UnsupportedImageMediaTypeError extends Error {
  /** Browser-declared MIME value, possibly empty. */
  readonly mediaType: string

  /** @param mediaType - Browser-declared MIME value, possibly empty. */
  constructor(mediaType: string) {
    super(`unsupported image media type: ${mediaType || '(empty)'}`)
    this.name = 'UnsupportedImageMediaTypeError'
    this.mediaType = mediaType
  }
}

/** Scope-addressed conversation service (root singleton, provided as `conversation`). */
export class ConversationController extends Service implements IConversation {
  /** The per-session input machine registry (SessionInputResolver face). */
  readonly input: SessionInputResolver
  /** The per-session composer-block registry. */
  readonly blocks: ComposerBlocks
  /** Live upload state per file-kind draft; images never appear here. */
  readonly admissions: ComposerAdmissionRegistry
  readonly fileUploads: SnapshotStore<Record<string, DraftFileUpload>> = createSnapshotStore<Record<string, DraftFileUpload>>({})
  private readonly restoredDrafts = new Map<string, { sessionId: string; input: SessionInput; proof: RestoredDraftProof; cleared?: boolean }>()
  private readonly draftHydrations = new Map<string, Promise<void>>()
  private readonly suspendedDrafts = new Map<string, () => void>()
  private readonly suspension = { generation: 0 }
  private readonly draftStorage = orderedDraftAttachmentStorage(browserDraftAttachmentStorage())
  private readonly draftAttachments = new Map<DraftAttachmentId, ComposerAttachment>()
  private readonly fileUploadOperations = new Map<DraftAttachmentId, {
    readonly controller: AbortController
    readonly done: Promise<void>
  }>()
  private readonly pendingFileUploads = new Set<Promise<void>>()
  private readonly fileUploadQueue: Array<{
    readonly run: () => Promise<void>
    readonly settle: () => void
  }> = []
  private activeFileUploads = 0
  private readonly maxConcurrentFileUploads: number

  private readonly translate?: (key: ConversationKey) => string
  private t(key: ConversationKey): string { return this.translate?.(key) ?? en[key] }
  message(error: unknown): string {
    if (error && typeof error === 'object' && 'code' in error && typeof error.code === 'string' && Object.hasOwn(en, error.code))
      return this.t(error.code as ConversationKey)
    return error instanceof Error ? error.message : String(error)
  }

  /**
   * @param ctx - owning root context (the plugin apply context; the service
   * registers itself and follows that fiber's lifetime).
   * @param config - carries the SessionInputResolver and composer-block registry
   * constructed by the plugin apply (the same instances the slot inject
   * factories close over).
   */
  constructor(ctx: Context, config: {
    input: SessionInputResolver
    blocks: ComposerBlocks
    maxConcurrentFileUploads: number
    admissions?: ComposerAdmissionRegistry
    t?: (key: ConversationKey) => string
  }) {
    super(ctx, 'conversation')
    this.translate = config.t
    this.admissions = config.admissions ?? new ComposerAdmissionRegistry()
    this.input = config.input
    this.blocks = config.blocks
    this.maxConcurrentFileUploads = config.maxConcurrentFileUploads
    ctx.effect(() => async () => {
      const operations = [...this.fileUploadOperations.values()]
      for (const operation of operations) operation.controller.abort()
      await Promise.allSettled([...this.pendingFileUploads])
      this.fileUploadOperations.clear()
      this.fileUploadQueue.length = 0
      for (const attachment of this.draftAttachments.values()) {
        if (attachment.kind === 'image') revokePreview(attachment.previewUrl)
      }
      this.draftAttachments.clear()
      this.fileUploads.set({})
    }, 'conversation draft attachments')
  }

  /**
   * Send a prompt into the scoped session. Business failures also land in the
   * session snapshot's promptError (object-layer state); the rejection here
   * exists for caller choreography (the composer restores the draft on it).
   * @param text - prompt text, sent verbatim as one text block.
   */
  async send(text: string): Promise<void> {
    const session = this.scopedSession('send')
    const result = await session.prompt([{ type: 'text', text }], 'queue')
    if (!result.ok) throw new Error(`conversation.send failed: ${result.error.code}: ${result.error.message}`)
  }

  /**
   * Submit ordered draft attachments with text through one host admission. A local
   * submission echo enters the session snapshot synchronously; serialization
   * and the prompt round-trip start after the browser can paint it. On the
   * echo's observed retirement seeds admitted image previews into the durable
   * cache and removes every attachment from the draft registry. On failure,
   * every attachment remains registered so the composer can restore it.
   * @param session - target session.
   * @param text - serialized prompt text.
   * @param attachmentIds - ordered draft-local attachment ids.
   * @param mode - queue or steer delivery selected by composer policy.
   * @param signal - optional cancellation for the complete Host admission.
   * @returns the Host admission outcome; local attachment preparation failures reject.
   */
  async sendSession(
    session: SessionFace,
    text: string,
    attachmentIds: readonly DraftAttachmentId[],
    mode: InputSubmitMode,
    signal?: AbortSignal,
    captured?: ComposerAdmissionCapture,
  ): Promise<SubmitOutcome> {
    const admission = captured === undefined ? this.admissions.capture(session.sessionId) : captured.admit
    // Preserve the known identity even when local attachment preparation fails.
    // No request was sent in that case, but a previous attempt may have landed.
    const snapshot = session.getSnapshot()
    const retry = admission === undefined && snapshot.subagent === null ? captured?.nativeRetry : undefined
    const sameRetry = retry && retry.text === text && retry.mode === mode
      && retry.attachmentIds.length === attachmentIds.length && attachmentIds.every((id, i) => retry.attachmentIds[i] === id)
    const hint = (requestId: string) => ({ requestId, text, attachmentIds: [...attachmentIds], mode })
    const withRetry = (cause: unknown, requestId: string) => Object.assign(new Error(cause instanceof Error ? cause.message : String(cause), { cause }), { nativeRetry: hint(requestId) })
    const prepare = () => {
      const attachments = this.resolveDraftAttachments(attachmentIds)
      if (attachments.length !== attachmentIds.length) {
        throw new Error(this.t('draft.attachmentMissing'))
      }
      const uploads = this.fileUploads.getSnapshot()
      const uploadFor = (attachment: ComposerFileAttachment): Extract<DraftFileUpload, { status: 'ready' }> => {
        const upload = uploads[attachment.id]
        if (upload === undefined || upload.status !== 'ready') {
          throw new Error(this.t('draft.uploadPending'))
        }
        return upload
      }
      const pendingAttachments = attachments.map(attachment => attachment.kind === 'image'
        ? {
          type: 'image' as const,
          value: {
            previewUrl: attachment.previewUrl,
            ...(attachment.file.name === '' ? {} : { name: attachment.file.name }),
            ...(attachment.width === undefined ? {} : { width: attachment.width }),
            ...(attachment.height === undefined ? {} : { height: attachment.height }),
          },
        }
        : { type: 'file' as const, value: uploadFor(attachment).file })
      const serializeAttachments = (): Promise<Parameters<SessionFace['prompt']>[0]> => Promise.all(
        attachments.map(async attachment => attachment.kind === 'image'
          ? { type: 'image' as const, ...await this.encodeImage(attachment.file) }
          : { type: 'file' as const, receiptId: uploadFor(attachment).receiptId }),
      )
      return { attachments, pendingAttachments, serializeAttachments }
    }
    let prepared: ReturnType<typeof prepare>
    try { prepared = prepare() } catch (cause) {
      if (sameRetry && !signal?.aborted) throw withRetry(cause, retry.requestId)
      throw cause
    }
    const { attachments, pendingAttachments, serializeAttachments } = prepared
    // Reuse is allowed only for the same restored editor intent and the same
    // serialized payload. A new edit, mode, attachment, owner, or session
    // goes through the ordinary submission path with a new identity.
    // DSH subagent delivery does not deduplicate request IDs; preserve its
    // original path rather than presenting same-ID retries as safe.
    type RequestId = NonNullable<Parameters<SessionFace['prompt']>[3]>
    if (sameRetry) {
      try {
        const uploaded = await serializeAttachments()
        const content = [...uploaded, ...(text === '' ? [] : [{ type: 'text' as const, text }])]
        const result = await session.prompt(content, mode, signal, retry.requestId as RequestId)
        if (!result.ok) return { kind: 'error', nativeRetry: hint(retry.requestId) }
        this.releaseDraftAttachments(attachments)
        return { kind: 'success' }
      } catch (cause) { if (signal?.aborted) throw cause; throw withRetry(cause, retry.requestId) }
    }
    if (snapshot.subagent !== null) {
      const uploaded = await serializeAttachments()
      const content = [...uploaded, ...(text === '' ? [] : [{ type: 'text' as const, text }])]
      const accepted = admission
        ? await admission({ session, requestId: randomUUID(), text, content, mode, signal, draftAttachments: attachments, onDraftPersisted: captured?.onDraftPersisted })
        : (await session.prompt(content, mode, signal)).ok
      if (accepted) this.releaseDraftAttachments(attachments)
      return accepted ? { kind: 'success' } : { kind: 'error' }
    }
    let finishRetirement: ((retirement: PendingSubmissionRetirement) => void) | undefined
    let observed = false
    const retirement = attachments.length === 0
      ? undefined
      : new Promise<PendingSubmissionRetirement>((resolve) => { finishRetirement = resolve })
    const submission = session.beginSubmission({
      mode,
      text,
      attachments: pendingAttachments,
      onRetire: (settlement) => {
        observed = settlement.reason === 'observed'
        this.settleSubmittedAttachments(session.sessionId, attachments, settlement)
        finishRetirement?.(settlement)
      },
    })
    let content: Parameters<SessionFace['prompt']>[0]
    try {
      await nextPaint()
      const uploaded = await serializeAttachments()
      content = [...uploaded, ...(text === '' ? [] : [{ type: 'text' as const, text }])]
    } catch (error) {
      submission.abandon()
      throw error
    }
    let accepted: boolean
    try {
      accepted = admission
        ? await admission({ session, requestId: submission.requestId, text, content, mode, signal, draftAttachments: attachments, onDraftPersisted: captured?.onDraftPersisted })
        : (await session.prompt(content, mode, signal, submission.requestId)).ok
    } catch (error) { submission.abandon(); if (!admission && observed) return { kind: 'success' }; if (admission || signal?.aborted) throw error; throw withRetry(error, submission.requestId) }
    if (!accepted) { submission.abandon(); return !admission && observed ? { kind: 'success' } : admission ? { kind: 'error' } : { kind: 'error', nativeRetry: hint(submission.requestId) } }
    if (retirement !== undefined && (await retirement).reason !== 'observed')
      return admission ? { kind: 'error' } : { kind: 'error', nativeRetry: hint(submission.requestId) }
    return { kind: 'success' }
  }

  /**
   * Create runtime-only draft attachments. Files whose browser MIME is an
   * accepted image type become image drafts (object URL preview, bytes sent
   * with the prompt); every other file becomes a file draft whose background
   * upload starts immediately and remains owned by this service across Session
   * navigation until completion or explicit removal.
   * @param sessionId - target Agent-scope identity.
   * @param files - browser files to register.
   * @returns ordered draft descriptors.
   */
  createDrafts(sessionId: SessionId, files: readonly File[]): readonly ComposerAttachment[] {
    return files.map((file) => {
      if (isImageMediaType(file.type)) {
        const attachment = browserDraftAttachment(file)
        this.draftAttachments.set(attachment.id, attachment)
        probeDimensions(attachment)
        return attachment
      }
      const attachment: ComposerFileAttachment = {
        kind: 'file',
        id: randomUUID() as DraftAttachmentId,
        file,
      }
      this.draftAttachments.set(attachment.id, attachment)
      this.beginFileUpload(sessionId, attachment)
      return attachment
    })
  }

  /** Rehydrate the existing native attachment rail; generic files obtain fresh authorized receipts. */
  bindAttachmentDraft(sessionId: SessionId, input: SessionInput) {
    const binding = bindAttachmentDraft({
      sessionId, input, storage: this.draftStorage, t: key => this.t(key),
      resolve: ids => this.resolveDraftAttachments(ids),
      release: ids => { for (const id of ids) this.releaseDraftAttachment(id) },
      restore: saved => saved.map(item => {
        // IDs survive refresh, but a new in-memory registry owns every URL/upload lifecycle.
        if (this.draftAttachments.has(item.id)) return item.id
        const attachment: ComposerAttachment = item.kind === 'image'
          ? { ...item, kind: 'image', previewUrl: URL.createObjectURL(item.file) }
          : { ...item, kind: 'file' }
        this.draftAttachments.set(item.id, attachment)
        if (attachment.kind === 'image') probeDimensions(attachment)
        else this.beginFileUpload(sessionId, attachment)
        return item.id
      }),
    })
    this.draftHydrations.set(sessionId, binding.ready)
    return { ready: binding.ready, get saving() { return binding.saving }, flush: () => binding.flush(), dispose: () => {
      binding.dispose()
      for (const [id, draft] of this.restoredDrafts) if (draft.sessionId === sessionId) this.restoredDrafts.delete(id)
      if (this.draftHydrations.get(sessionId) === binding.ready) this.draftHydrations.delete(sessionId)
    } }
  }

  markRestoredDraft(sessionId: string, requestId: string, proof: RestoredDraftProof): void {
    const scope = (this.ctx.sessions as unknown as ISessions).binding(sessionId as SessionId)
    if (scope) this.restoredDrafts.set(requestId, { sessionId, input: this.input.for(scope.ctx), proof })
  }

  async settleRestoredDraft(sessionId: string, requestId: string, state: 'accepted' | 'failed'): Promise<void> {
    const restored = this.restoredDrafts.get(requestId)
    if (!restored || restored.sessionId !== sessionId) return
    const scope = (this.ctx.sessions as unknown as ISessions).binding(sessionId as SessionId)
    // A new shell (including refresh) has no revision evidence; never guess from equal text.
    if (state === 'accepted' && scope && this.input.for(scope.ctx) === restored.input) {
      restored.cleared ||= restored.input.discardRestoredDraft(restored.proof)
      if (restored.cleared) {
        await this.checkpointDraft(sessionId)
        for (const id of restored.proof.attachmentIds) this.releaseDraftAttachment(id as DraftAttachmentId)
      }
    }
    this.restoredDrafts.delete(requestId)
  }

  async resolveTextDraftConflict(sessionId: string, id: string, revision: string, action: 'restore' | 'discard'): Promise<void> {
    const persistence = browserTextDrafts()
    if (action === 'discard') { await persistence.discard(sessionId, id, revision); return }
    const record = persistence.backups(sessionId).find(record => record.id === id && record.revision === revision)
    if (!record) throw new Error(this.t('draft.textBackupMissing'))
    const scope = (this.ctx.sessions as unknown as ISessions).binding(sessionId as SessionId)
    if (!scope) throw new Error(this.t('draft.openOriginal'))
    const input = this.input.for(scope.ctx), current = input.state.getSnapshot()
    if (current.phase !== 'plain') throw new Error(this.t('draft.finishInput'))
    if (current.draft && current.draft !== record.text) throw new Error(this.t('draft.newText'))
    if (!current.draft) input.setDraft(record.text)
    await checkpointConversationDraft(sessionId, input.state.getSnapshot().draft)
  }

  async attachmentDraftConflicts(sessionId: string) {
    const records = await this.draftStorage.listConflicts?.(sessionId) ?? []
    return records.map(record => ({ id: record.id, revision: record.revision, names: record.attachments.map(item => item.file.name) }))
  }

  async resolveAttachmentDraftConflict(sessionId: string, id: string, revision: string, action: 'restore' | 'discard'): Promise<void> {
    const records = await this.draftStorage.listConflicts?.(sessionId) ?? []
    const record = records.find(record => record.id === id && record.revision === revision)
    if (!record) throw new Error(this.t('draft.attachmentsBackupMissing'))
    if (action === 'restore') {
      const scope = (this.ctx.sessions as unknown as ISessions).binding(sessionId as SessionId)
      if (!scope) throw new Error(this.t('draft.openOriginal'))
      const input = this.input.for(scope.ctx), current = input.state.getSnapshot()
      const ids = current.attachmentIds
      if (ids.length && (ids.length !== record.attachments.length || ids.some((id, i) => id !== record.attachments[i]!.id))) {
        throw new Error(this.t('draft.otherAttachments'))
      }
      await this.restoreSubmissionDraft(sessionId, current.draft, record.attachments, [...ids])
      // Recovery copies into the composer. Keep the backup until explicit discard;
      // another live window may still be updating this branch.
      return
    }
    await this.draftStorage.removeConflict?.(sessionId, id, revision)
  }

  private async checkpointDraftAttachments(sessionId: string, input: SessionInput): Promise<void> {
    try {
      await this.draftStorage.write(sessionId, this.resolveDraftAttachments(input.state.getSnapshot().attachmentIds)
        .map(({ id, kind, file }) => ({ id, kind, file })))
    } catch (error) {
      // A conflict error is raised only after the alternate bytes commit.
      // Quota, transaction and validation failures still block recovery acknowledgment.
      if (!(error instanceof DraftAttachmentConflictError)) throw error
      input.notify('info', this.t(error.code))
    }
  }

  /** Materialize the shell before waiting; its initial binding is deferred during service construction. */
  private async restoredDraftInput(sessionId: string, unavailable: string): Promise<SessionInput> {
    const sessions = this.ctx.sessions as unknown as ISessions
    const scope = sessions.binding(sessionId as SessionId)
    if (!scope) throw new Error(unavailable)
    const input = this.input.for(scope.ctx)
    await this.input.attachmentsReady?.(scope.ctx)
    await this.draftHydrations.get(sessionId)
    const current = sessions.binding(sessionId as SessionId)
    if (current !== scope || this.input.for(current.ctx) !== input) throw new Error(unavailable)
    return input
  }

  async checkpointDraft(sessionId: string): Promise<void> {
    const input = await this.restoredDraftInput(sessionId, this.t('draft.originalClosed'))
    await this.checkpointDraftAttachments(sessionId, input)
    await checkpointConversationDraft(sessionId, input.state.getSnapshot().draft)
  }

  async hasContinuationDraftCandidate(excludeSessionId: string): Promise<boolean> {
    if (!this.draftStorage?.hasAnyExcept) return true
    const sessions = this.ctx?.sessions as unknown as ISessions | undefined
    const rows = sessions?.list?.getSnapshot?.()?.byId
    if (rows) {
      for (const sid of Object.keys(rows)) {
        if (sid === excludeSessionId) continue
        const scope = sessions.binding(sid as SessionId)
        if (!scope) continue
        const snap = this.input.for(scope.ctx).state.getSnapshot()
        if (snap.draft !== '' || snap.attachmentIds.length > 0) return true
      }
    }
    if (typeof localStorage !== 'undefined') {
      try {
        const storage = scopedDraftStorage(localStorage, nativeConnectionId())
        const primaryExclude = `dsh.conversation.${excludeSessionId}`
        const backupExclude = `worka.conversation.text-draft.v1:${encodeURIComponent(excludeSessionId)}:`
        for (let index = 0; index < storage.length; index++) {
          const key = storage.key(index)
          if (!key) continue
          if (key.startsWith('dsh.conversation.') && key !== 'dsh.conversation.contentWidth' && key !== primaryExclude) {
            const parsed: unknown = JSON.parse(storage.getItem(key) ?? '{}')
            if (parsed && typeof parsed === 'object' && 'draft' in parsed && typeof parsed.draft === 'string' && parsed.draft !== '') return true
          } else if (key.startsWith('worka.conversation.text-draft.v1:') && !key.startsWith(backupExclude)) {
            const parsed: unknown = JSON.parse(storage.getItem(key) ?? 'null')
            if (parsed && typeof parsed === 'object' && 'text' in parsed && typeof parsed.text === 'string' && parsed.text !== '') return true
          }
        }
      } catch {
        return true
      }
    }
    try {
      return await this.draftStorage.hasAnyExcept(excludeSessionId)
    } catch {
      return true
    }
  }

  /** Both bindings are retained by the caller. Keep the original backup until the destination is durable. */
  async continueDraft(from: string, to: string, options?: { intermediate?: boolean }): Promise<void> {
    const storage = scopedDraftStorage(localStorage, nativeConnectionId())
    const key = `worka.conversation.continued:${from}:${to}`
    if (storage.getItem(key)) return
    const binding = (this.ctx.sessions as unknown as ISessions).binding(from as SessionId)
    if (!binding) throw new Error(this.t('draft.originalNotLoaded'))
    const input = this.input.for(binding.ctx)
    await this.input.attachmentsReady?.(binding.ctx)
    await this.draftHydrations.get(from)
    const initial = input.state.getSnapshot()
    if (initial.draft === '' && initial.attachmentIds.length === 0) {
      storage.setItem(key, 'done')
      return
    }
    const resume = input.suspendDraft()
    try {
      await this.checkpointDraft(from)
      const state = input.state.getSnapshot()
      const attachments = this.resolveDraftAttachments(state.attachmentIds)
      if (attachments.length !== state.attachmentIds.length) throw new Error(this.t('draft.attachmentsPendingSwitch'))
      if (state.draft !== '' || attachments.length > 0) {
        if (options?.intermediate) {
          const targetInput = await this.restoredDraftInput(to, this.t('draft.openBeforeRestore'))
          const targetState = targetInput.state.getSnapshot()
          if ((targetState.draft !== '' && targetState.draft !== state.draft) || targetState.attachmentIds.length > 0) {
            storage.setItem(key, 'done')
            return
          }
        }
        // New identities prevent upload receipts for the original Session leaking into the continuation.
        await this.restoreSubmissionDraft(to, state.draft, attachments.map(item => ({...item,id:`continued:${to}:${item.id}`})))
      }
      storage.setItem(key, 'done')
    } finally { resume() }
  }

  /** Document removal also drops retained sessions, not only the visible composer. */
  async checkpointForSuspend(sessionId: string): Promise<void> {
    if (this.suspendedDrafts.size) throw new Error(this.t('draft.switching'))
    const generation = this.suspension.generation
    const sessions = [...new Set([sessionId, ...this.draftHydrations.keys()])]
    try {
      for (const id of sessions) await this.checkpointSessionForSuspend(id, generation)
    } catch (error) { this.resumeDraft(sessionId); throw error }
  }

  /** A strict checkpoint, unlike the recovery-only checkpoint above. */
  private async checkpointSessionForSuspend(sessionId: string, generation: number): Promise<void> {
    const input = await this.restoredDraftInput(sessionId, this.t('draft.conversationNotOpen'))
    if (generation !== this.suspension.generation) throw new Error(this.t('draft.switchCancelled'))
    if (this.suspendedDrafts.has(sessionId)) throw new Error(this.t('draft.switching'))
    const resume = input.suspendDraft()
    this.suspendedDrafts.set(sessionId, resume)
    try {
      const before = input.state.getSnapshot()
      const attachments = this.resolveDraftAttachments(before.attachmentIds)
      if (attachments.length !== before.attachmentIds.length) throw new Error(this.t('draft.attachmentsIncomplete'))
      // Conflicts preserve backup bytes but cannot guarantee automatic restoration.
      await this.draftStorage.write(sessionId, attachments.map(({ id, kind, file }) => ({ id, kind, file })))
      const writer = browserTextDrafts().writer(sessionId)
      await writer.write(before.draft)
      if (writer.error) throw new Error(this.t(writer.error))
      if (this.suspendedDrafts.get(sessionId) !== resume) throw new Error(this.t('draft.switchCancelled'))
      const after = input.state.getSnapshot()
      if (before.draft !== after.draft || before.draftRev !== after.draftRev
        || before.attachmentIds.length !== after.attachmentIds.length
        || before.attachmentIds.some((id, i) => id !== after.attachmentIds[i])) throw new Error(this.t('draft.changedBeforeSwitch'))
    } catch (error) {
      if (this.suspendedDrafts.get(sessionId) === resume) this.suspendedDrafts.delete(sessionId)
      resume()
      throw error
    }
  }

  resumeDraft(sessionId: string): void {
    // This is a document-wide suspension, addressed by the parent's visible session.
    void sessionId
    this.suspension.generation++
    for (const resume of this.suspendedDrafts.values()) resume()
    this.suspendedDrafts.clear()
  }

  async restoreSubmissionDraft(sessionId: string, text: string,
    saved: readonly { id: string; kind: 'image' | 'file'; file: File }[], expectedAttachmentIds?: readonly string[]): Promise<void> {
    const input = await this.restoredDraftInput(sessionId, this.t('draft.openBeforeRestore'))
    const current = input.state.getSnapshot()
    if (expectedAttachmentIds && (current.attachmentIds.length !== expectedAttachmentIds.length
      || current.attachmentIds.some((id, i) => id !== expectedAttachmentIds[i]))) {
      throw new Error(this.t('draft.attachmentSelectionChanged'))
    }
    if (current.draft !== '' && current.draft !== text) {
      throw new Error(this.t('draft.newContent'))
    }
    const existing = new Set<string>(current.attachmentIds)
    const restored = saved.filter(item => !existing.has(item.id)).map(item => {
      const id = item.id as DraftAttachmentId
      if (!this.draftAttachments.has(id)) {
        const attachment: ComposerAttachment = item.kind === 'image'
          ? { ...item, id, kind: 'image', previewUrl: URL.createObjectURL(item.file) }
          : { ...item, id, kind: 'file' }
        this.draftAttachments.set(id, attachment)
        if (attachment.kind === 'image') probeDimensions(attachment)
        else this.beginFileUpload(sessionId as SessionId, attachment)
      }
      return id
    })
    if (!input.addAttachments(restored)) throw new Error(this.t('draft.inputBusy'))
    if (current.draft === '') input.setDraft(text)
    await this.checkpointDraftAttachments(sessionId, input)
    await checkpointConversationDraft(sessionId, input.state.getSnapshot().draft)
  }

  /**
   * Restart one failed file upload.
   * @param sessionId - target Agent-scope identity.
   * @param id - draft attachment id whose upload previously failed.
   */
  retryFileUpload(sessionId: SessionId, id: DraftAttachmentId): void {
    const attachment = this.draftAttachments.get(id)
    if (attachment === undefined || attachment.kind !== 'file') return
    if (this.fileUploads.getSnapshot()[id]?.status !== 'error') return
    this.beginFileUpload(sessionId, attachment)
  }

  /**
   * Stage carried file drafts again for a new Session.
   * @param sessionId - target Agent-scope identity after a Workspace switch.
   * @param ids - carried draft attachment ids.
   */
  rebindDraftFiles(sessionId: SessionId, ids: readonly DraftAttachmentId[]): void {
    for (const id of ids) {
      const attachment = this.draftAttachments.get(id)
      if (attachment?.kind === 'file') this.beginFileUpload(sessionId, attachment)
    }
  }

  private beginFileUpload(sessionId: SessionId, attachment: ComposerFileAttachment): void {
    this.fileUploadOperations.get(attachment.id)?.controller.abort()
    const controller = new AbortController()
    this.fileUploads.update((draft) => {
      draft[attachment.id] = { status: 'uploading', loaded: 0 }
    })
    let settle!: () => void
    const done = new Promise<void>((resolve) => { settle = resolve })
    this.fileUploadOperations.set(attachment.id, { controller, done })
    this.pendingFileUploads.add(done)
    void done.then(() => { this.pendingFileUploads.delete(done) })
    const run = async (): Promise<void> => {
      try {
        if (controller.signal.aborted
          || this.fileUploadOperations.get(attachment.id)?.controller !== controller) return
        const result = await this.ctx.fileUpload.upload(
          sessionId,
          attachment.file,
          attachment.file.name === '' ? undefined : attachment.file.name,
          controller.signal,
          (progress) => {
            if (this.fileUploadOperations.get(attachment.id)?.controller !== controller) return
            this.fileUploads.update((draft) => {
              if (!(attachment.id in draft)) return
              draft[attachment.id] = {
                status: 'uploading',
                loaded: progress.loaded,
                ...(progress.total === undefined ? {} : { total: progress.total }),
              }
            })
          },
        )
        if (this.fileUploadOperations.get(attachment.id)?.controller !== controller) return
        this.fileUploads.update((draft) => {
          if (!(attachment.id in draft)) return
          draft[attachment.id] = result.ok
            ? { status: 'ready', receiptId: result.value.receiptId, file: result.value.file }
            : { status: 'error', message: result.error.message }
        })
      } catch (error) {
        if (this.fileUploadOperations.get(attachment.id)?.controller !== controller) return
        this.fileUploads.update((draft) => {
          if (!(attachment.id in draft)) return
          draft[attachment.id] = {
            status: 'error',
            message: error instanceof Error ? error.message : String(error),
          }
        })
      } finally {
        if (this.fileUploadOperations.get(attachment.id)?.controller === controller) {
          this.fileUploadOperations.delete(attachment.id)
        }
      }
    }
    this.fileUploadQueue.push({ run, settle })
    this.pumpFileUploads()
  }

  /** Start queued upload Workers until the configured concurrency is occupied. */
  private pumpFileUploads(): void {
    while (this.activeFileUploads < this.maxConcurrentFileUploads) {
      const task = this.fileUploadQueue.shift()
      if (task === undefined) return
      this.activeFileUploads += 1
      void task.run().finally(() => {
        this.activeFileUploads -= 1
        task.settle()
        this.pumpFileUploads()
      })
    }
  }

  /**
   * Resolve ordered input-state ids to runtime-owned draft attachments.
   * @param ids - draft attachment ids.
   * @returns descriptors that remain live, in requested order.
   */
  resolveDraftAttachments(ids: readonly DraftAttachmentId[]): readonly ComposerAttachment[] {
    const attachments: ComposerAttachment[] = []
    for (const id of ids) {
      const attachment = this.draftAttachments.get(id)
      if (attachment !== undefined) attachments.push(attachment)
    }
    return attachments
  }

  /**
   * Serialize ordered draft attachments to command-submit wire payloads without
   * sending or releasing them. Images are encoded; generic files cite receipts
   * from their completed background uploads and never reread browser bytes.
   * @param attachmentIds - ordered draft-local attachment ids.
   * @returns wire payloads in id order.
   */
  async serializeDraftAttachments(
    attachmentIds: readonly DraftAttachmentId[],
  ): Promise<DraftAttachmentSerializationResult> {
    const attachments = this.resolveDraftAttachments(attachmentIds)
    if (attachments.length !== attachmentIds.length) {
      throw new Error(this.t('draft.attachmentMissing'))
    }
    const uploads = this.fileUploads.getSnapshot()
    return {
      attachments: await Promise.all(attachments.map(async (attachment) => {
        if (attachment.kind === 'image') return { type: 'image' as const, ...await this.encodeImage(attachment.file) }
        const upload = uploads[attachment.id]
        if (upload === undefined || upload.status !== 'ready') {
          throw new Error(this.t('draft.uploadPending'))
        }
        return { type: 'file' as const, receiptId: upload.receiptId }
      })),
    }
  }

  /**
   * Release one browser-owned draft attachment, aborting its active upload.
   * @param id - draft attachment id.
   */
  releaseDraftAttachment(id: DraftAttachmentId): void {
    const attachment = this.draftAttachments.get(id)
    if (attachment === undefined) return
    const operation = this.fileUploadOperations.get(id)
    this.fileUploadOperations.delete(id)
    operation?.controller.abort()
    this.draftAttachments.delete(id)
    if (attachment.kind === 'image') {
      revokePreview(attachment.previewUrl)
      return
    }
    // The stored Host object stays durable; only the draft's upload state ends.
    this.fileUploads.set(Object.fromEntries(
      Object.entries(this.fileUploads.getSnapshot()).filter(([key]) => key !== id),
    ))
  }

  /**
   * Release a set of browser-owned draft attachments.
   * @param attachments - descriptors to release.
   */
  releaseDraftAttachments(attachments: readonly ComposerAttachment[]): void {
    for (const attachment of attachments) this.releaseDraftAttachment(attachment.id)
  }

  /** Apply one operation to a pending queue occurrence. */
  async updateQueue(itemId: MessageId, action: QueueAction): Promise<void> {
    const session = this.scopedSession('updateQueue')
    const result = await session.updateQueue(itemId, action)
    if (!result.ok) {
      if (
        action.kind === 'steer'
        && (result.error.code === 'session/steer-unavailable' || result.error.code === 'session/queue-item-not-found')
      ) return
      throw new Error(`conversation.updateQueue failed: ${result.error.code}: ${result.error.message}`)
    }
  }

  /** Cancel the scoped session's in-flight turn while preserving Queue (failures land in promptError and reject, as in send). */
  async cancel(): Promise<void> {
    const session = this.scopedSession('cancel')
    const result = await session.cancel()
    if (!result.ok) throw new Error(`conversation.cancel failed: ${result.error.code}: ${result.error.message}`)
  }

  /** Pull one older history page for the scoped Session. */
  async loadOlder(): Promise<void> {
    await this.scopedSession('loadOlder').loadOlder()
  }

  /** Resolve the caller scope's session face or throw on root contexts. */
  private scopedSession(op: string): SessionFace {
    const id = this.scopeId(op)
    const binding = this.requireSessions().binding(id)
    if (binding === undefined) throw new Error(`conversation.${op}: session "${id}" resolved no binding`)
    return binding.session
  }

  /** Read the caller's session scope tag via the sessions service; root contexts fail loud. */
  private scopeId(op: string): SessionId {
    const id = this.requireSessions().scopeOf(this.ctx)
    if (id === undefined) {
      throw new Error(`conversation.${op} requires a session scope — address one via ctx.sessions.scope(id).conversation`)
    }
    return id
  }

  private requireSessions(): ISessions {
    // Strict ctx.get, not the injection proxy: the scope-addressed pattern
    // reads the service off whatever context the tracker rebound.
    const sessions = this.ctx.get('sessions')
    if (sessions === undefined) throw new Error('conversation: sessions service unavailable')
    return sessions as unknown as ISessions
  }

  /**
   * Settle one submission's draft attachments when its echo retires. Observed:
   * each image leaves the registry, handing its preview URL to the durable
   * image cache (seeded under the admitted reference so the transcript node
   * renders immediately while the cache reads canonical bytes) or revoking it
   * when the cache already holds that reference. Failed: nothing changes;
   * the ids stay registered for the composer's rail restore.
   */
  private settleSubmittedAttachments(
    sessionId: SessionId,
    attachments: readonly ComposerAttachment[],
    retirement: PendingSubmissionRetirement,
  ): void {
    if (retirement.reason !== 'observed') return
    const uiConversation = this.ctx.get('uiConversation')
    let observedIndex = 0
    for (const attachment of attachments) {
      const live = this.draftAttachments.get(attachment.id)
      const ref = retirement.attachments[observedIndex++]
      if (live === undefined) continue
      if (attachment.kind === 'file') {
        this.releaseDraftAttachment(attachment.id)
        continue
      }
      this.draftAttachments.delete(attachment.id)
      if (ref !== undefined && 'mediaType' in ref
        && uiConversation?.seedImageUrl(sessionId, ref, attachment.previewUrl) === true) continue
      revokePreview(attachment.previewUrl)
    }
  }

  /** Canonical base64 wire form of one browser image file. */
  private async encodeImage(file: File): Promise<Omit<Extract<SubmitAttachment, { type: 'image' }>, 'type'>> {
    return {
      mediaType: imageMediaType(file.type),
      data: await base64ImageOf(file),
      ...(file.name === '' ? {} : { name: file.name }),
    }
  }
}

function imageMediaType(value: string): ImageMediaType {
  switch (value) {
    case 'image/png':
    case 'image/jpeg':
    case 'image/webp':
    case 'image/gif':
      return value
    default:
      throw new UnsupportedImageMediaTypeError(value)
  }
}

/**
 * Whether a browser-declared MIME selects the image draft path (all other files upload verbatim).
 * @param value - the browser's declared MIME type.
 * @returns whether the file is an accepted raster image.
 */
export function isImageMediaType(value: string): boolean {
  return value === 'image/png' || value === 'image/jpeg' || value === 'image/webp' || value === 'image/gif'
}

function revokePreview(url: string): void {
  if (url.startsWith('blob:')) URL.revokeObjectURL(url)
}

import type { ComposerNextStep } from '../next-step-contract';
import type { ComposerAdmission, ComposerAdmissionProvider } from '../../vendor/dsh-conversation/src/client/contract/admission';
import type { ConversationReferenceOwner, HomeReplyQuote, HomeReplyReference, ReferenceDelivery } from '../conversation-reference-contract';

import type { PendingReference, ReferenceSendRequest, ReferenceSendResult } from '../reference-send-contract';
export type { PendingReference, ReferenceSendRequest, ReferenceSendResult } from '../reference-send-contract';
type Transport = (request: ReferenceSendRequest, signal?: AbortSignal) => Promise<ReferenceSendResult>;
export type SelectedHomeReply = { readonly reference: HomeReplyReference; readonly preview: string };
type ReplyDraft = { reference?: HomeReplyReference; selected?: SelectedHomeReply; explicit?: true; inflight?: true };
type ReplyCallbacks = {
  onSubmitted?: (sessionId: string, quote: HomeReplyQuote) => void;
  onFailed?: (sessionId: string, requestId: string) => void;
};
/** Frozen selection and delivery bridge for the resident native composer. No editor mutation lives here. */
export class NativeReferenceAdmission implements ComposerAdmissionProvider {
  private sessions = new Map<string, { owner: ConversationReferenceOwner; references?: PendingReference[]; consumed: ReferenceSendRequest['references']; noteId?: string }>();
  private nextSteps = new Map<string, ComposerNextStep>();
  private acceptedSessions = new Set<string>();
  private sending = new Set<string>();
  private lastFailed = new Map<string, { requestId: string; fingerprint: string; replyContext?: HomeReplyReference }>();
  private replyDrafts = new Map<string, ReplyDraft>();
  private listeners = new Set<() => void>();
  private disposed = false;
  constructor(
    private readonly send: Transport,
    private readonly visibleReply?: (sessionId: string) => HomeReplyReference | undefined,
    private readonly replyCallbacks?: ReplyCallbacks,
  ) {}
  draftChanged = (sessionId: string, active: boolean) => {
    // Explicit reply/cancel choices belong to the next send, including an empty
    // editor and the native composer's optimistic clear or failed-send restore.
    if (this.replyDrafts.get(sessionId)?.explicit) return;
    if (!active) { this.replyDrafts.delete(sessionId); return; }
    // The absence of a visible reply is also frozen. Later background arrivals
    // cannot become the owner of a draft already being written.
    if (!this.replyDrafts.has(sessionId)) this.replyDrafts.set(sessionId, { reference: this.visibleReply?.(sessionId) });
  };
  selectReply(sessionId: string, reference: HomeReplyReference, preview = '') {
    const current = this.selectedReplyFor(sessionId);
    if (current?.reference.sessionId === reference.sessionId && current.reference.messageId === reference.messageId) return;
    const selected = { reference: { ...reference }, preview };
    this.replyDrafts.set(sessionId, { reference: selected.reference, selected, explicit: true });
    this.nextSteps.delete(sessionId);
    this.lastFailed.delete(sessionId);
    this.changed();
  }
  selectedReplyFor(sessionId: string): SelectedHomeReply | undefined {
    const draft = this.replyDrafts.get(sessionId);
    return draft?.inflight ? undefined : draft?.selected;
  }
  clearReply(sessionId: string) {
    const current = this.replyDrafts.get(sessionId);
    if (current?.explicit && !current.reference && !current.inflight) return;
    // Absence is intentional: deleting the draft would pick the latest visible
    // message again. Retire this choice only after its submission is accepted.
    this.replyDrafts.set(sessionId, { explicit: true });
    this.nextSteps.delete(sessionId);
    this.lastFailed.delete(sessionId);
    this.changed();
  }
  private availableReferences(sessionId: string) {
    if (this.sending.has(sessionId)) return [];
    return this.sessions.get(sessionId)?.references?.filter(item => !item.locked) ?? [];
  }
  subscribe = (changed: () => void) => { this.listeners.add(changed); return () => { this.listeners.delete(changed); }; };
  private changed() { for (const listener of this.listeners) listener(); }
  bind(owner: ConversationReferenceOwner, noteId?: string) {
    this.nextSteps.delete(owner.sessionId);
    const previous = this.sessions.get(owner.sessionId);
    if (previous && previous.owner.desktopId !== owner.desktopId) { this.replyDrafts.delete(owner.sessionId); this.lastFailed.delete(owner.sessionId); }
    this.sessions.set(owner.sessionId, { owner: { ...owner }, noteId,
      consumed: previous?.owner.desktopId === owner.desktopId ? previous.consumed : [],
      ...(previous?.owner.desktopId === owner.desktopId ? { references: previous.references } : {}) });
    this.changed();
  }
  update(owner: ConversationReferenceOwner, references: readonly PendingReference[]) {
    const session = this.sessions.get(owner.sessionId);
    if (!session || session.owner.desktopId !== owner.desktopId) return false;
    // A consumed/locked server snapshot is not a new editor intent after a lost reply.
    // Preserve the visible selection until retry or an explicit reference edit.
    if (this.lastFailed.has(owner.sessionId)) {
      if (references.every(item => session.references?.some(old => old.referenceId === item.referenceId && old.revision === item.revision))) return false;
      this.lastFailed.delete(owner.sessionId);
    }
    // A list read can finish after the send receipt, including across a retained-frame rebind.
    session.references = structuredClone(references.filter(item =>
      !session.consumed.some(sent => sent.referenceId === item.referenceId && sent.revision === item.revision)));
    this.changed(); return true;
  }
  forgetFailed(sessionId: string) { this.lastFailed.delete(sessionId); }
  referencesFor(sessionId: string): readonly PendingReference[] | undefined { return this.sessions.get(sessionId)?.references; }
  isEmpty(sessionId: string) {
    return this.isIdle(sessionId) && !this.acceptedSessions.has(sessionId);
  }
  isIdle(sessionId: string): boolean {
    return !this.sending.has(sessionId) && !this.selectedReplyFor(sessionId) && this.sessions.get(sessionId)?.references?.length === 0;
  }
  canSuggest(sessionId: string) { return this.isIdle(sessionId); }
  stageNextStep(candidate: ComposerNextStep, sessionId = candidate.sessionId): boolean {
    if (!sessionId || candidate.sessionId !== sessionId) return false;
    const current = this.sessions.get(sessionId);
    if (!current || current.owner.desktopId !== candidate.desktopId || current.noteId !== candidate.noteId || !this.isIdle(sessionId)) return false;
    this.nextSteps.set(sessionId, structuredClone(candidate));
    return true;
  }
  hasContent = (sessionId: string) => this.availableReferences(sessionId).some(item => !!item.body.trim());
  capture = (sessionId: string) => {
    const current = this.sessions.get(sessionId);
    if (!current) return undefined;
    const nextStep = this.nextSteps.get(sessionId);
    this.nextSteps.delete(sessionId);
    const references = structuredClone(this.availableReferences(sessionId));
    const rawDraft = this.replyDrafts.get(sessionId);
    const draftReply = rawDraft?.inflight ? undefined : rawDraft;
    const replyContext = structuredClone(draftReply ? draftReply.reference : this.visibleReply?.(sessionId));
    // Native Home text and reference text share the same request journal when
    // they carry a reply or an explicit cancellation awaiting its send receipt.
    // Ordinary unanchored input stays native.
    if (!references.length && !nextStep && !replyContext && !draftReply?.explicit && (this.sending.has(sessionId) || !this.lastFailed.get(sessionId)?.replyContext)) return undefined;
    const frozen = structuredClone(current);
    // A conversation binding is not an operation target. Free chat is admitted;
    // concrete AI note operations are checked by the host dispatch boundary.
    const noteIds = [...new Set(references.flatMap(item => item.noteIds))];
    const explicitQuote = Boolean(draftReply?.selected && replyContext);
    const admit = async (submission: ComposerAdmission): Promise<boolean> => {
      if (submission.session.sessionId !== frozen.owner.sessionId) throw new Error('对话已切换，发送已取消');
      if (submission.signal?.aborted) throw new Error('发送已取消');
      const attachments: ReferenceDelivery['attachments'] = submission.content.flatMap(part => part.type === 'text' ? [] : [part]);
      const binding = this.sessions.get(sessionId);
      if (binding?.owner.desktopId !== frozen.owner.desktopId || (nextStep && binding.noteId !== frozen.noteId)) throw new Error('对话已切换，发送已取消');
      if (nextStep && (submission.text !== nextStep.command || references.length || attachments.length || submission.mode !== 'queue' || !this.isIdle(sessionId))) throw new Error('建议的内容或材料已改变，请重新确认');
      if (this.disposed) throw new Error('对话已关闭，发送已取消');
      const request: ReferenceSendRequest = { ...frozen.owner, requestId: submission.requestId, text: submission.text,
        references: references.map(({ referenceId, revision }) => ({ referenceId, revision })),
        noteIds, ...(nextStep ? { nextStep } : {}),
        ...(explicitQuote && draftReply?.selected?.preview ? { replyPreview: draftReply.selected.preview } : {}),
        delivery: { mode: submission.mode, attachments: structuredClone(attachments), ...(replyContext ? { replyContext } : {}) } };
      const fingerprint = JSON.stringify([frozen.owner, submission.text, submission.mode,
        (submission.draftAttachments ?? []).map(item => item.id), request.references, nextStep ?? null,
        draftReply?.explicit ? replyContext ?? null : undefined]);
      const ownsReplyIntent = () => {
        const draft = this.replyDrafts.get(sessionId);
        return draft === draftReply || (!draftReply?.explicit && !draft?.explicit);
      };
      const previous = ownsReplyIntent() && !this.sending.has(sessionId) ? this.lastFailed.get(sessionId) : undefined;
      if (previous?.fingerprint === fingerprint) {
        request.requestId = previous.requestId;
        if (previous.replyContext) request.delivery.replyContext = { ...previous.replyContext };
        else delete request.delivery.replyContext;
      }
      else if (ownsReplyIntent()) this.lastFailed.delete(sessionId);
      const retry = { requestId: request.requestId, fingerprint, ...(request.delivery.replyContext ? { replyContext: { ...request.delivery.replyContext } } : {}) };
      if (ownsReplyIntent()) this.lastFailed.set(sessionId, retry);
      if (draftReply && this.replyDrafts.get(sessionId) === draftReply) draftReply.inflight = true;
      if (explicitQuote && request.delivery.replyContext) {
        this.replyCallbacks?.onSubmitted?.(sessionId, {
          requestId: request.requestId,
          replyContext: { ...request.delivery.replyContext },
          preview: draftReply!.selected!.preview,
        });
      }
      this.sending.add(sessionId); this.changed();
      try {
        const result = await this.send(request, submission.signal);
        if (result.state !== 'accepted') throw new Error(result.message ?? (result.state === 'unknown' ? '未收到本次发送回执，请重试' : '消息未发送，正文、附件和引用已保留'));
        if (this.lastFailed.get(sessionId) === retry) this.lastFailed.delete(sessionId);
        if (this.replyDrafts.get(sessionId) === draftReply) this.replyDrafts.delete(sessionId);
        this.acceptedSessions.add(sessionId);
        const session = this.sessions.get(sessionId);
        if (session?.owner.desktopId === frozen.owner.desktopId) {
          session.consumed.push(...request.references);
          session.references = session.references?.filter(item => !request.references.some(sent => sent.referenceId === item.referenceId && sent.revision === item.revision));
        }
        this.changed();
        return true;
      } catch (error) {
        if (draftReply && this.replyDrafts.get(sessionId) === draftReply) delete draftReply.inflight;
        if (explicitQuote) this.replyCallbacks?.onFailed?.(sessionId, request.requestId);
        throw error;
      } finally { this.sending.delete(sessionId); this.changed(); }
    };
    return admit;
  };

  dispose() { this.disposed = true; this.acceptedSessions.clear(); this.sessions.clear(); this.nextSteps.clear(); this.lastFailed.clear(); this.replyDrafts.clear(); this.sending.clear(); this.listeners.clear(); }
}

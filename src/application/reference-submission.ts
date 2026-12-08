import type { ConversationReferenceOwner, ReferenceDelivery, ReferenceSubmission } from '../conversation-reference-contract';
import type { ConversationReferences, ReferenceAttempt } from './conversation-references';
import type { ReferenceImages } from '../reference-images';
import { AdmissionOwner } from '../lifecycle/admission-owner';
import { referencePrompt } from './reference-prompt';
import { CloudControlError } from '../cloud-control';

export type ReferencePromptPart = { type: 'text'; text: string } | { type: 'annotation-context'; reference: import('../conversation-reference-contract').ConversationReference } | ReferenceDelivery['attachments'][number];
type Input = { locale?: string; owner: ConversationReferenceOwner; requestId: string; text: string;
  references: { referenceId: string; revision: number }[]; delivery: ReferenceDelivery };
type Ports = {
  references: Pick<ConversationReferences, 'prepare' | 'settle' | 'submission' | 'cancelUnadmitted'>;
  images: Pick<ReferenceImages, 'read'>;
  native: {
    validate?(sessionId: string, delivery: ReferenceDelivery): Promise<void>;
    /** Preference preparation precedes the submission journal. */
    prepare?(sessionId: string): Promise<string>;
    receipt(sessionId: string, requestId: string): Promise<string | undefined>;
    prepareRoute?(sessionId:string, requestId:string, route:ReferenceDelivery['route'], references:import('../conversation-reference-contract').ConversationReference[]):Promise<void>;
    prepareParts?(receiptSessionId: string, content: ReferencePromptPart[]): Promise<ReferencePromptPart[]>;
    admit(sessionId: string, requestId: string, content: ReferencePromptPart[], mode: 'queue' | 'steer', locale?: string, receiptSessionId?: string, route?:ReferenceDelivery['route'], annotation?:boolean, references?: import('../conversation-reference-contract').ConversationReference[]): Promise<string>;
  };
};

/** Admission is journalled before the one native call. A lost receipt never causes a blind resend. */
export class ReferenceSubmissionService {
  private readonly admission = new AdmissionOwner('reference submissions', () => new Error('工作台正在关闭，请稍后重试'));
  private active = new Map<string, Promise<ReferenceSubmission>>();
  private paused = false;
  constructor(private readonly ports: Ports) {}
  pause(): void { this.paused = true; }
  resume(): void { this.paused = false; }
  isIdle(): boolean { return this.active.size === 0; }
  beginClose(): void { void this.admission.close(); }
  close(): Promise<void> { return this.admission.close(); }
  submit(input: Input): Promise<ReferenceSubmission> {
    if (this.paused) return Promise.reject(new CloudControlError(503, 'Workspace is preparing to sleep'));
    const frozen = structuredClone(input);
    return this.admission.run(() => {
      if (this.paused) throw new CloudControlError(503, 'Workspace is preparing to sleep');
      return this.submitFrozen(frozen);
    });
  }
  cancelUnadmitted(owner: ConversationReferenceOwner, requestId: string) {
    const frozenOwner = { ...owner };
    return this.admission.run(async () => {
      const existing = await this.ports.references.submission(frozenOwner, requestId);
      return this.ports.references.cancelUnadmitted(existing?.owner ?? frozenOwner, requestId);
    });
  }
  /** Receipt-only reconciliation: never prepare, build content, or admit a prompt. */
  status(owner: ConversationReferenceOwner, requestId: string) {
    const frozenOwner = { ...owner };
    return this.admission.run(async () => {
      const submission = await this.ports.references.submission(frozenOwner, requestId);
      if (!submission) return { state: 'missing' as const };
      if (submission.state === 'accepted' || submission.state === 'failed') return { state: submission.state };
      if (submission.state === 'prepared') return { state: 'unknown' as const, canCancel: true as const };
      const receipt = await this.ports.native.receipt(submission.owner.sessionId, requestId);
      if (receipt) {
        await this.ports.references.settle(submission.owner, requestId, 'accepted', receipt);
        return { state: 'accepted' as const };
      }
      return { state: 'unknown' as const };
    });
  }
  private async submitFrozen(frozen: Input): Promise<ReferenceSubmission> {
    const receiptSessionId = frozen.owner.sessionId;
    const previous = await this.ports.references.submission(frozen.owner, frozen.requestId);
    let owner = previous?.owner ?? frozen.owner;
    if (!previous) {
      const prepared = await this.ports.native.prepare?.(owner.sessionId) ?? owner.sessionId;
      owner = { ...owner, sessionId: prepared };
      // A cancellation that arrived while model maintenance waited retains its
      // original owner and still seals this exact request before native input.
      const cancelled = await this.ports.references.submission(frozen.owner, frozen.requestId);
      if (cancelled?.state === 'failed') return cancelled;
    }
    const key = JSON.stringify([owner.desktopId, owner.sessionId, frozen.requestId]);
    const submission = await this.ports.references.prepare(owner, frozen.requestId, frozen.text, frozen.references, frozen.delivery, frozen.locale);
    const running = this.active.get(key);
    if (running) return running;
    const pending = this.deliver(submission, receiptSessionId);
    this.active.set(key, pending);
    void pending.finally(() => { if (this.active.get(key) === pending) this.active.delete(key); }).catch(() => {});
    return pending;
  }
  private async deliver(submission: ReferenceAttempt, receiptSessionId = submission.owner.sessionId): Promise<ReferenceSubmission> {
    const { owner, requestId } = submission;
    const journalReceipt: ReferenceSubmission = { owner, requestId, state: submission.state, createdAt: submission.createdAt,
      references: submission.references.map(({ referenceId, revision }) => ({ referenceId, revision })),
      ...(submission.nativeMessageId ? { nativeMessageId: submission.nativeMessageId } : {}) };
    if (submission.state === 'accepted' || submission.state === 'failed') return this.ports.references.submission(owner, requestId).then(saved => saved!);
    if (submission.state === 'unknown') {
      const nativeReceipt = await this.ports.native.receipt(owner.sessionId, requestId);
      return nativeReceipt ? this.ports.references.settle(owner, requestId, 'accepted', nativeReceipt) : (await this.ports.references.submission(owner, requestId))!;
    }
    let content: ReferencePromptPart[];
    try {
      // Persist the attempt first so a pre-admission refusal has a recoverable terminal result.
      // Reconciliation of accepted/unknown attempts above must never revalidate or resend.
      await this.ports.native.validate?.(owner.sessionId, submission.delivery ?? { mode: 'queue', attachments: [] });
      content = [{ type: 'text', text: submission.text }];
      for (const reference of submission.references) {
        content.push(submission.delivery?.annotation ? { type: 'annotation-context', reference } : { type: 'text', text: referencePrompt(reference) });
        if (reference.screenshot) {
          const asset = await this.ports.images.read(owner, reference.referenceId, reference.screenshot.assetId);
          if (asset.image.sha256 !== reference.screenshot.sha256) throw new Error('引用截图已变化');
          content.push({ type: 'image', mediaType: asset.image.mediaType, data: asset.bytes.toString('base64') });
        }
      }
      content.push(...submission.delivery?.attachments ?? []);
      if(submission.delivery?.route&&!submission.delivery.annotation)throw new Error('Record routes require annotations');
      if(submission.delivery?.annotation)await this.ports.native.prepareRoute?.(owner.sessionId,requestId,submission.delivery.route,submission.references);
      content = await this.ports.native.prepareParts?.(receiptSessionId, content) ?? content;
    } catch {
      // No native operation started; this failure can safely release the references.
      return this.ports.references.settle(owner, requestId, 'failed');
    }
    try { await this.ports.references.settle(owner, requestId, 'unknown'); }
    catch (error) {
      // Cancellation can win while validation/screenshots are still being prepared.
      const current = await this.ports.references.submission(owner, requestId);
      if (current?.state === 'failed') return current;
      throw error;
    }
    try {
      const receipt = await this.ports.native.admit(owner.sessionId, requestId, content, submission.delivery?.mode ?? 'queue', submission.locale, receiptSessionId, submission.delivery?.annotation ? submission.delivery.route : undefined, submission.delivery?.annotation, submission.delivery?.annotation ? submission.references : undefined);
      return await this.ports.references.settle(owner, requestId, 'accepted', receipt);
    } catch {
      // Native may already have accepted. Retain this request for receipt-only recovery.
      const receipt = await this.ports.native.receipt(owner.sessionId, requestId).catch(() => undefined);
      return receipt ? this.ports.references.settle(owner, requestId, 'accepted', receipt)
        : { ...journalReceipt, state: 'unknown' };
    }
  }
}

import { generationLocale } from '../generation-locale';
import { createHash } from 'node:crypto';
import { canonicalJson } from '../canonical-json';
import type { CoreStore } from '../core/store';
import type { SessionRef } from '../core/types';
import type { ConversationReference, ConversationReferenceInput, ConversationReferenceOwner, HomeReplyQuote, ReferenceSubmission, ReferenceDelivery } from '../conversation-reference-contract';

type ReferenceMarker = Pick<ConversationReference, 'referenceId' | 'createdAt' | 'revision'>;
type Entry = { inputHash: string; reference: ConversationReference | ReferenceMarker; removed?: boolean; consumed?: string; lockedBy?: string };
type Inbox = { schemaVersion: 2; owner: ConversationReferenceOwner; entries: Record<string, Entry>; submissions: Record<string, ReferenceSubmission & { inputHash: string; frozenReferences?: ConversationReference[] }>; cancelled?: Record<string, number> };
export type ReferenceAttempt = Omit<ReferenceSubmission, 'references'> & { text: string; delivery?: ReferenceDelivery; references: ConversationReference[] };
type Ports = {
  core: Pick<CoreStore, 'getSession' | 'readRecord' | 'updateRecord'>;
  /** Validate capture shape, referenced note ownership and screenshot asset access before storage. */
  validateCapture: (owner: ConversationReferenceOwner, reference: ConversationReferenceInput) => Promise<void>;
};
const hash = (value: unknown) => createHash('sha256').update(canonicalJson(value)).digest('hex');
const key = (owner: ConversationReferenceOwner) => `conversation-references:${hash([owner.desktopId, owner.sessionId])}`;
function identifier(value: string) {
  if (typeof value !== 'string' || !value.trim() || value.length > 200 || ['__proto__', 'constructor', 'prototype'].includes(value)) throw new Error('引用标识无效');
}
/** Read existing receipts along a verified continuation; never prepare or reconcile a send. */
export async function readReferenceSubmission(core: Pick<CoreStore, 'readRecord' | 'getSession'>, owner: ConversationReferenceOwner, requestId: string): Promise<ReferenceSubmission | undefined> {
  const seen = new Set<string>();
  for (;;) {
    if (seen.has(owner.sessionId)) throw new Error('发送回执的会话续接形成循环');
    seen.add(owner.sessionId);
    const inbox = (await core.readRecord<Inbox>('records', key(owner)))?.value;
    const saved = inbox?.submissions[requestId];
    if (saved) return receipt(saved);
    const cancelledAt = inbox?.cancelled?.[requestId];
    if (cancelledAt !== undefined) return { owner, requestId, references: [], state: 'failed', createdAt: cancelledAt };
    const session = (await core.getSession(owner.sessionId))?.value;
    if (!session?.continuedToSessionId || session.desktopId !== owner.desktopId) return;
    const next = (await core.getSession(session.continuedToSessionId))?.value;
    if (!next || next.desktopId !== owner.desktopId || next.continuedFromSessionId !== owner.sessionId || next.scope === 'workspace') return;
    owner = { ...owner, sessionId: next.id };
  }
}

const empty = (owner: ConversationReferenceOwner): Inbox => ({ schemaVersion: 2, owner, entries: {}, submissions: {} });
const receipt = (submission: ReferenceSubmission & { inputHash?: string }): ReferenceSubmission => ({
  requestId: submission.requestId, owner: { ...submission.owner },
  references: submission.references.map(({ referenceId, revision }) => ({ referenceId, revision })),
  state: submission.state, createdAt: submission.createdAt,
  ...(submission.acceptedAt === undefined ? {} : { acceptedAt: submission.acceptedAt }),
  ...(submission.locale ? { locale: submission.locale } : {}),
  ...(submission.nativeMessageId ? { nativeMessageId: submission.nativeMessageId } : {}),
  ...(submission.replyContext ? { replyContext: { ...submission.replyContext } } : {}),
  ...(submission.replyPreview ? { replyPreview: submission.replyPreview } : {}),
});

/** Prepared requests own their snapshot; editing the draft never changes an in-flight send. */
export function compactReferenceInbox(inbox: Inbox): Inbox {
  for (const [id, submission] of Object.entries(inbox.submissions)) {
    const frozenReferences = submission.state === 'prepared'
      ? submission.frozenReferences
      : undefined;
    inbox.submissions[id] = { ...receipt(submission), inputHash: submission.inputHash, ...(frozenReferences ? { frozenReferences } : {}) };
  }
  for (const entry of Object.values(inbox.entries)) if (entry.removed || entry.consumed) {
    const { referenceId, createdAt, revision } = entry.reference;
    entry.reference = { referenceId, createdAt, revision };
  }
  return inbox;
}

function pendingReference(entry: Entry | undefined): ConversationReference {
  if (!entry || entry.removed || entry.consumed || !('body' in entry.reference)) throw new Error('找不到待发送引用');
  return entry.reference;
}

/** Durable draft ownership only. This service has no model, planner or send capability. */
export class ConversationReferences {
  constructor(private readonly ports: Ports, private readonly clock: () => number = Date.now) {}
  private async authorize(owner: ConversationReferenceOwner) {
    identifier(owner.desktopId); identifier(owner.sessionId);
    const session = await this.ports.core.getSession(owner.sessionId);
    if (!session || session.value.desktopId !== owner.desktopId || session.value.scope === 'workspace') throw new Error('引用会话不属于当前桌面');
  }
  /** Commit these revision-checked changes together with the session ownership switch. */
  async continuationWrites(from: ConversationReferenceOwner, to: ConversationReferenceOwner) {
    await this.authorize(from); await this.authorize(to);
    const target = await this.ports.core.getSession(to.sessionId);
    if (from.desktopId !== to.desktopId || target?.value.continuedFromSessionId !== from.sessionId) throw new Error('引用交接的会话不匹配');
    const source = await this.ports.core.readRecord<Inbox>('records', key(from));
    if (!source) return [];
    const destination = await this.ports.core.readRecord<Inbox>('records', key(to));
    const before = compactReferenceInbox(structuredClone(source.value)), after = structuredClone(destination?.value ?? empty(to));
    const writes: Parameters<CoreStore['commitRecords']>[0][number][] = [];
    for (const [id, entry] of Object.entries(before.entries)) {
      if (entry.removed || entry.consumed) continue;
      const reference = pendingReference(entry);
      if (after.entries[id]) throw new Error('交接目标已有同名引用');
      after.entries[id] = {...entry,reference:{...reference,owner:{...to}}};
      delete after.entries[id]!.lockedBy;
      entry.removed = true;
      if (reference.screenshot) {
        const asset = await this.ports.core.readRecord<{owner:ConversationReferenceOwner;referenceId:string;image:import('../conversation-reference-contract').ConversationReferenceScreenshot}>('records', reference.screenshot.assetId);
        if (!asset || asset.value.owner.sessionId !== from.sessionId || asset.value.owner.desktopId !== from.desktopId || asset.value.referenceId !== id) throw new Error('引用截图归属不匹配');
        writes.push({table:'records',key:asset.key,expectedRevision:asset.revision,value:{...asset.value,owner:{...to}}});
      }
    }
    writes.push({table:'records',key:source.key,expectedRevision:source.revision,value:compactReferenceInbox(before)},
      {table:'records',key:key(to),expectedRevision:destination?.revision ?? null,value:compactReferenceInbox(after)});
    return writes;
  }
  private async update(owner: ConversationReferenceOwner, change: (inbox: Inbox) => void, beforeCommit?: () => Promise<void>) {
    owner = { desktopId: owner.desktopId, sessionId: owner.sessionId };
    await this.authorize(owner);
    return (await this.ports.core.updateRecord<Inbox>('records', key(owner), async previous => {
      await beforeCommit?.();
      const inbox = compactReferenceInbox(previous ?? empty(owner));
      change(inbox);
      return compactReferenceInbox(inbox);
    })).value;
  }
  async list(owner: ConversationReferenceOwner) {
    owner = { desktopId: owner.desktopId, sessionId: owner.sessionId };
    identifier(owner.desktopId); identifier(owner.sessionId);
    // A conversation that is still being prepared has no session yet, so it cannot hold references: nothing to list, not an error.
    if (!await this.ports.core.getSession(owner.sessionId)) return [];
    await this.authorize(owner);
    const inbox = (await this.ports.core.readRecord<Inbox>('records', key(owner)))?.value;
    return Object.values(inbox?.entries ?? {}).filter(entry => !entry.removed && !entry.consumed).map(entry => ({ ...pendingReference(entry), locked: !!entry.lockedBy }));
  }
  async replyQuotes(owner: ConversationReferenceOwner): Promise<HomeReplyQuote[]> {
    owner = { desktopId: owner.desktopId, sessionId: owner.sessionId };
    identifier(owner.desktopId); identifier(owner.sessionId);
    const initial = await this.ports.core.getSession(owner.sessionId);
    if (!initial) return [];
    await this.authorize(owner);
    const quotes: HomeReplyQuote[] = [];
    const seen = new Set<string>();
    const seenRequests = new Set<string>();
    let currentId: string | undefined = owner.sessionId;
    for (let hop = 0; currentId && hop < 32 && !seen.has(currentId); hop++) {
      seen.add(currentId);
      const inbox = (await this.ports.core.readRecord<Inbox>('records', key({ desktopId: owner.desktopId, sessionId: currentId })))?.value;
      for (const submission of Object.values(inbox?.submissions ?? {})) {
        if ((submission.state !== 'accepted' && submission.state !== 'unknown')
          || !submission.replyContext || !submission.replyPreview || seenRequests.has(submission.requestId)) continue;
        seenRequests.add(submission.requestId);
        quotes.push({
          requestId: submission.requestId,
          replyContext: { ...submission.replyContext },
          preview: submission.replyPreview,
        });
      }
      const session: SessionRef | undefined = hop === 0 ? initial.value : (await this.ports.core.getSession(currentId))?.value;
      const previousId: string | undefined = session?.continuedFromSessionId;
      if (!previousId) break;
      const previous: SessionRef | undefined = (await this.ports.core.getSession(previousId))?.value;
      if (!previous || previous.desktopId !== owner.desktopId || previous.continuedToSessionId !== currentId || previous.scope === 'workspace') break;
      currentId = previous.id;
    }
    return quotes;
  }
  async recordReplyPreview(owner: ConversationReferenceOwner, requestId: string, preview: string): Promise<{ accepted: boolean }> {
    owner = { desktopId: owner.desktopId, sessionId: owner.sessionId };
    identifier(requestId);
    await this.authorize(owner);
    const normalized = Array.from(preview.replace(/\s+/gu, ' ').trim()).slice(0, 240).join('');
    if (!normalized) return { accepted: false };
    const saved = await readReferenceSubmission(this.ports.core, owner, requestId);
    if (!saved || saved.state === 'failed' || !saved.replyContext) return { accepted: false };
    await this.update(saved.owner, state => {
      const sub = state.submissions[requestId];
      if (sub && sub.state !== 'failed' && sub.replyContext && !sub.replyPreview) sub.replyPreview = normalized;
    });
    return { accepted: true };
  }
  async submission(owner: ConversationReferenceOwner, requestId: string): Promise<ReferenceSubmission | undefined> {
    owner = { desktopId: owner.desktopId, sessionId: owner.sessionId };
    identifier(requestId);
    await this.authorize(owner);
    return readReferenceSubmission(this.ports.core, owner, requestId);
  }
  /** Seal absent/prepared requests in the same transaction used by admission. Never cancels native work. */
  async cancelUnadmitted(owner: ConversationReferenceOwner, requestId: string) {
    owner = { desktopId: owner.desktopId, sessionId: owner.sessionId };
    identifier(requestId);
    const inbox = await this.update(owner, state => {
      const submission = state.submissions[requestId];
      if (submission) {
        if (submission.state !== 'prepared') return;
        submission.state = 'failed';
        for (const reference of submission.references) {
          const entry = state.entries[reference.referenceId];
          if (entry?.lockedBy === requestId) delete entry.lockedBy;
        }
        return;
      }
      (state.cancelled ??= {})[requestId] ??= Date.now();
    });
    const state = inbox.submissions[requestId]?.state;
    return { state: !state || state === 'failed' ? 'failed' as const
      : state === 'accepted' ? 'accepted' as const : 'unknown' as const };
  }
  async add(owner: ConversationReferenceOwner, input: ConversationReferenceInput, beforeCommit?: () => Promise<void>) {
    owner = { desktopId: owner.desktopId, sessionId: owner.sessionId };
    identifier(input.referenceId); identifier(input.source.id);
    if (!input.body.trim() || Buffer.byteLength(input.body) > 32_768 || input.source.label.length > 200) throw new Error('批注正文或来源无效');
    // Freeze before any await: caller mutation cannot change admitted evidence.
    const captured = structuredClone(input);
    await this.authorize(owner);
    await this.ports.validateCapture(owner, captured);
    const inputHash = hash(captured);
    const inbox = await this.update(owner, state => {
      const existing = state.entries[captured.referenceId];
      if (existing) {
        if (existing.inputHash !== inputHash) throw new Error('同一引用 ID 已用于其他内容');
        return; // A retry cannot resurrect a deleted or consumed reference.
      }
      if (Object.values(state.entries).filter(entry => !entry.removed && !entry.consumed).length >= 128) throw new Error('待发送引用过多，请先发送或移除');
      state.entries[captured.referenceId] = { inputHash, reference: { ...captured, owner: { ...owner }, schemaVersion: 1, createdAt: Date.now(), revision: 1 } };
    }, beforeCommit);
    const saved = inbox.entries[captured.referenceId]!;
    return { reference: 'body' in saved.reference ? saved.reference : { ...captured, ...saved.reference, owner, schemaVersion: 1 as const }, status: saved.consumed ? 'consumed' as const : saved.removed ? 'removed' as const : 'pending' as const };
  }
  async edit(owner: ConversationReferenceOwner, referenceId: string, revision: number, body: string) {
    owner = { desktopId: owner.desktopId, sessionId: owner.sessionId };
    identifier(referenceId);
    if (!body.trim() || Buffer.byteLength(body) > 32_768) throw new Error('批注正文无效');
    const inbox = await this.update(owner, state => {
      const entry = state.entries[referenceId];
      if (!entry || entry.removed || entry.consumed) throw new Error('找不到待发送引用');
      if (entry.reference.revision !== revision) throw new Error('批注已修改，请刷新后重试');
      entry.reference = { ...pendingReference(entry), body, revision: revision + 1 };
      delete entry.lockedBy;
    });
    return pendingReference(inbox.entries[referenceId]);
  }
  async remove(owner: ConversationReferenceOwner, referenceId: string) {
    owner = { desktopId: owner.desktopId, sessionId: owner.sessionId };
    identifier(referenceId);
    await this.update(owner, state => {
      const entry = state.entries[referenceId];
      if (!entry || entry.consumed) return;
      entry.removed = true;
    });
  }
  async prepare(owner: ConversationReferenceOwner, requestId: string, text: string, references: { referenceId: string; revision: number }[], delivery?: ReferenceDelivery, requestedLocale?: string): Promise<ReferenceAttempt> {
    owner = { desktopId: owner.desktopId, sessionId: owner.sessionId };
    identifier(requestId);
    if (typeof text !== 'string' || Buffer.byteLength(text) > 262_144 || references.length > 128) throw new Error('待发送内容过大');
    const selected = structuredClone(references);
    const locale = generationLocale(requestedLocale);
    delivery = delivery ? structuredClone(delivery) : undefined;
    if (delivery && (delivery.attachments.length > 32 || Buffer.byteLength(JSON.stringify(delivery)) > 20 * 1024 * 1024)) throw new Error('附件过大');
    selected.forEach(item => identifier(item.referenceId));
    if (new Set(selected.map(item => item.referenceId)).size !== selected.length) throw new Error('引用重复');
    const inputHash = hash({ text, references: selected, ...(delivery ? { delivery } : {}) });
    const inbox = await this.update(owner, state => {
      if (state.cancelled?.[requestId] !== undefined) throw new Error('该发送请求已取消，请从恢复的草稿重新发送');
      const existing = state.submissions[requestId];
      if (existing) {
        if (existing.inputHash !== inputHash) throw new Error('发送请求 ID 已用于其他内容');
        return;
      }
      const frozen = selected.map(item => {
        const entry = state.entries[item.referenceId];
        if (!entry || entry.removed || entry.consumed || entry.reference.revision !== item.revision) throw new Error('引用已改变，请重新确认后发送');
        return pendingReference(entry);
      });
      if (!text.trim() && !frozen.some(reference => reference.body.trim()) && !delivery?.attachments.length) throw new Error('没有待发送内容');
      for (const item of selected) state.entries[item.referenceId]!.lockedBy = requestId;
      state.submissions[requestId] = { requestId, owner: { ...owner }, references: selected, frozenReferences: structuredClone(frozen), ...(locale ? { locale } : {}), ...(delivery?.replyContext ? { replyContext: { ...delivery.replyContext } } : {}), state: 'prepared', createdAt: Date.now(), inputHash };
    });
    const submission = receipt(inbox.submissions[requestId]!);
    // Only a prepared attempt needs content. Replays of terminal/unknown receipts never rebuild or resend it.
    const frozen = submission.state === 'prepared' ? inbox.submissions[requestId]!.frozenReferences! : [];
    return { ...submission, text, ...(delivery ? { delivery } : {}), references: frozen };
  }
  /** Receipt state belongs to its request; only the matching draft revision is consumed. */
  async settle(owner: ConversationReferenceOwner, requestId: string, outcome: 'accepted' | 'failed' | 'unknown', nativeMessageId?: string, replyPreview?: string) {
    owner = { desktopId: owner.desktopId, sessionId: owner.sessionId };
    identifier(requestId);
    if (outcome === 'accepted') identifier(nativeMessageId!);
    const inbox = await this.update(owner, state => {
      const submission = state.submissions[requestId];
      if (!submission) throw new Error('找不到冻结的发送');
      if (submission.state === 'accepted') {
        if (outcome === 'accepted' && submission.nativeMessageId !== nativeMessageId) throw new Error('接纳回执不一致');
        return;
      }
      if (submission.state === 'failed') {
        if (outcome !== 'failed') throw new Error('已确认未接纳，不能改写该次发送结果');
        return;
      }
      submission.state = outcome;
      if (replyPreview && outcome !== 'failed' && !submission.replyPreview) {
        submission.replyPreview = replyPreview;
      }
      if (outcome === 'accepted') {
        submission.nativeMessageId = nativeMessageId;
        submission.acceptedAt = this.clock();
      }
      for (const reference of submission.references) {
        const entry = state.entries[reference.referenceId]!;
        if (entry.reference.revision !== reference.revision) continue;
        if (outcome === 'accepted') entry.consumed = requestId;
        if (outcome !== 'unknown' && entry.lockedBy === requestId) delete entry.lockedBy;
      }
    });
    return receipt(inbox.submissions[requestId]!);
  }
}

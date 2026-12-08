import type { Context } from '@deepseek-ai/cordis';
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client';
import type { SessionId } from '@deepseek-ai/dsh-session/types';
import type { ChatSnapshot, ChatNode } from '@deepseek-ai/dsh-client-ui-chat/client';
import { captureSavedImage, restoreSavedFile, serializeSavedFile, SAVED_FILE_LIMITS, SAVED_IMAGE_LIMITS } from '@dsh-workbench/runtime/internal';
import { nativeCopy } from './messages';
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment';
import { MAX_CONVERSATION_TEXT, validSavedComposerDraft, type SavedConversation, type SavedConversationMessage, type ComposerDraftUpdate } from '../conversation-recovery-contract';

/** Use the same public Chat projection the live message renderer consumes. */
export function savedConversation(sessionId: string, snapshot: ChatSnapshot, hasMore: boolean, image: (ref: ImageAttachmentRef) => string | undefined = () => undefined): SavedConversation {
  const messages: SavedConversationMessage[] = [];
  let size = 0, omitted = hasMore;
  let imageCount = 0, imageBytes = 0;
  const readImage = (ref: ImageAttachmentRef) => {
    const value = image(ref);
    if (!value || imageCount >= SAVED_IMAGE_LIMITS.count || imageBytes + value.length * 0.75 > SAVED_IMAGE_LIMITS.totalBytes) return;
    imageCount++; imageBytes += value.length * 0.75; return value;
  };
  for (const key of [...snapshot.order].reverse()) {
    const node = snapshot.nodes.get(key) as ChatNode | undefined;
    if (!node) continue;
    let message: SavedConversationMessage | undefined;
    if (node.kind === 'user' || node.kind === 'steering') {
      const data = node.data;
      const text = data.content.filter(part => part.type === 'text').map(part => part.text).join('\n');
      const attachments = data.content.filter(part => part.type !== 'text').map(part => ({ kind: part.type === 'image' ? 'image' as const : 'file' as const,
        name: 'name' in part && typeof part.name === 'string' ? part.name.slice(0, 1024) : part.type,
        ...(part.type === 'image' && 'attachment' in part && part.attachment ? { image: readImage(part.attachment as ImageAttachmentRef) } : {}) }));
      message = { id: key, role: 'user', text, time: data.time, ...(attachments.length ? { attachments: attachments.slice(0, 256) } : {}) };
    } else if (node.kind === 'assistant-step') {
      const data = node.data;
      const text = data.blocks.filter(block => block.kind === 'text').map(block => block.text).join('\n');
      const attachments = data.blocks.filter(block => block.kind === 'image').map(block => ({ kind: 'image' as const, name: 'image', image: readImage(block.attachment) }));
      if (text || attachments.length) message = { id: key, role: 'assistant', text, time: data.time,
        ...(data.status === 'running' ? { partial: true } : {}), ...(attachments.length ? { attachments: attachments.slice(0, 256) } : {}) };
    }
    if (!message) continue;
    if (messages.length === 200 || size + message.text.length > MAX_CONVERSATION_TEXT) { omitted = true; break; }
    messages.unshift(message); size += message.text.length;
  }
  return { version: 1, sessionId, messages, hasMore: omitted };
}

export interface ConversationRecoveryOptions {
  requestTimeoutMs?: number;
  retryDelaysMs?: readonly number[];
  inputDelayMs?: number;
}

/** One outstanding bridge request owns recovery. Changes while it is pending
 * are read again after its acknowledgement, never queued as large payloads. */
export function watchConversationRecovery(ctx: Context, sessionId: string, publish: (message: Record<string, unknown>) => void,
  options: ConversationRecoveryOptions = {}) {
  const binding = (ctx.sessions as unknown as ISessions).binding(sessionId as SessionId);
  if (!binding || !ctx.uiConversation) return { receive(_value: Record<string, unknown>) {}, checkpoint: async () => {}, dispose() {} };
  const input = ctx.conversation.input.for(binding.ctx);
  const source = ctx.uiConversation.binding(binding).target('chat');
  const timeoutMs = options.requestTimeoutMs ?? 8_000;
  const retryDelays = options.retryDelaysMs ?? [500, 1_500, 5_000];
  const initialRevision = input.state.getSnapshot().draftRev;
  let disposed = false, restored = false, warned = false, busy = false, wanted = true, hydrating = false;
  let previousDraft = '', previousMessages = '';
  let timer: ReturnType<typeof setTimeout> | undefined, retry: ReturnType<typeof setTimeout> | undefined;
  let readFailures = 0, writeFailures = 0, refreshId: string | undefined;
  let refreshQueued = false;
  type Proof = { draft: string; draftRev: number; attachmentIds: readonly string[] };
  let restoredProof: Proof | undefined;
  type Request = { id: string; mode: 'read' | 'write'; timer: ReturnType<typeof setTimeout>; replied?: boolean; refreshId?: string;
    draftKey?: string; messageKey?: string; attachmentIds?: string[] };
  let request: Request | undefined;
  const files = new WeakMap<File, ReturnType<typeof serializeSavedFile>>();
  let savedFiles = new Set<string>();
  const abort = new AbortController();
  const images = new Map<string, string>();
  let imageBytes = 0;
  const checkpoints = new Set<{ key: string; resolve(): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }>();
  let block: { reason: string } | undefined;
  const blockInput = () => {
    const registry = ctx.conversation.blocks;
    if (!registry || registry.storeFor(sessionId as SessionId).getSnapshot()) return;
    block = { reason: nativeCopy().recoveryLoading }; registry.set(sessionId as SessionId, block);
  };
  const unblockInput = () => {
    const registry = ctx.conversation.blocks;
    if (block && registry?.storeFor(sessionId as SessionId).getSnapshot() === block) registry.set(sessionId as SessionId, undefined);
    block = undefined;
  };
  const warn = (text = nativeCopy().recoverySaveFailed) => { if (!warned && !disposed) input.notify('error', text); warned = true; };
  const ready = (accepted: boolean, message?: string, id = refreshId) => {
    if (!disposed) publish({ type: 'recovery-ready', sessionId, accepted, ...(id ? { requestId: id } : {}), ...(message ? { message } : {}) });
  };
  const finishRequest = (current: Request) => {
    clearTimeout(current.timer);
    if (request === current) request = undefined;
  };
  const EMPTY_DRAFT_KEY = '["",[]]';
  const isPlainDraft = (value: ReturnType<typeof input.state.getSnapshot>) =>
    (value.phase === 'plain' || value.draftSuspended === true) && !value.occurrences.length;
  const draftKey = () => {
    const value = input.state.getSnapshot();
    return isPlainDraft(value) ? JSON.stringify([value.draft, value.attachmentIds]) : undefined;
  };
  const hasUnsavedDraft = (key = draftKey()) => {
    if (!key) return true;
    if (key === previousDraft) return false;
    return !(key === EMPTY_DRAFT_KEY && (previousDraft === '' || previousDraft === EMPTY_DRAFT_KEY));
  };
  const settleCheckpoints = (error?: Error) => {
    if (!error && (!restored || request?.mode === 'read' || request?.draftKey !== undefined || hasUnsavedDraft())) return;
    for (const pending of checkpoints) { clearTimeout(pending.timer); error ? pending.reject(error) : pending.resolve(); }
    checkpoints.clear();
  };
  const preserveVisibleForCheckpoint = () => {
    const key = draftKey();
    return key !== undefined && [...checkpoints].some(pending => pending.key === key);
  };
  const schedule = () => {
    wanted = true;
    if (!disposed && timer === undefined && !request && retry === undefined && restored)
      timer = setTimeout(() => { timer = undefined; void flush(); }, options.inputDelayMs ?? 150);
  };
  const failRead = (current: Request, message = nativeCopy().recoveryReadFailed, retryable = true) => {
    if (disposed || request !== current) return;
    finishRequest(current); restored = false;
    if (refreshQueued) { startRead(); return; }
    warn(message); ready(false, message);
    settleCheckpoints(new Error(message));
    if (retryable && readFailures < retryDelays.length) retry = setTimeout(() => { retry = undefined; startRead(); }, retryDelays[readFailures++]!);
    else { refreshId = undefined; unblockInput(); }
  };
  const failWrite = (current: Request) => {
    if (disposed || request !== current) return;
    finishRequest(current); warn(); wanted = true;
    if (current.draftKey !== undefined) settleCheckpoints(new Error(nativeCopy().recoverySaveFailed));
    else settleCheckpoints();
    if (refreshQueued) { startRead(); return; }
    if (checkpoints.size && hasUnsavedDraft()) { void flush(); return; }
    if (writeFailures < retryDelays.length) retry = setTimeout(() => { retry = undefined; void flush(); }, retryDelays[writeFailures++]!);
  };
  function startRead() {
    if (disposed || request) return;
    if (hydrating) { refreshQueued = true; return; }
    clearTimeout(timer); timer = undefined; clearTimeout(retry); retry = undefined;
    refreshQueued = false; restored = false; blockInput();
    const current: Request = { id: crypto.randomUUID(), mode: 'read', refreshId, timer: setTimeout(() => failRead(current), timeoutMs) };
    request = current;
    publish({ type: 'recovery-read', sessionId, requestId: current.id });
  }
  const captureImages = async () => {
    for (const element of document.querySelectorAll<HTMLImageElement>('[data-conversation-session] img')) {
      if (images.size >= SAVED_IMAGE_LIMITS.count || imageBytes >= SAVED_IMAGE_LIMITS.totalBytes) break;
      if (element.closest<HTMLElement>('[data-conversation-session]')?.dataset.conversationSession !== sessionId || images.has(element.src)) continue;
      const data = await captureSavedImage(element, abort.signal);
      if (data && imageBytes + data.length * 0.75 <= SAVED_IMAGE_LIMITS.totalBytes) { images.set(element.src, data); imageBytes += data.length * 0.75; }
    }
  };
  async function flush() {
    clearTimeout(timer); timer = undefined;
    if (disposed || request || !restored || refreshQueued) return;
    if (busy) { wanted = true; return; }
    busy = true; wanted = false;
    try {
      const draftOnly = checkpoints.size > 0;
      if (!draftOnly) await captureImages();
      if (disposed || !restored || refreshQueued) return;
      const snapshot = !draftOnly ? source.getSnapshot() : undefined, session = !draftOnly ? binding!.session.getSnapshot() : undefined;
      const data = snapshot && session?.openState === 'open' && !session.removed ? savedConversation(sessionId, snapshot, session.hasMore, ref => {
        const url = ctx.uiConversation.peekImageUrl(sessionId as SessionId, ref); return url ? images.get(url) : undefined;
      }) : undefined;
      const current = input.state.getSnapshot();
      const draft: ComposerDraftUpdate = { version: 1, text: current.draft, attachmentCount: current.attachmentIds.length };
      const messageKey = data ? JSON.stringify(data) : '', key = draftKey();
      if (!key) warn(nativeCopy().recoveryComplexDraft);
      const messagesChanged = Boolean(messageKey && messageKey !== previousMessages);
      const draftChanged = Boolean(key && hasUnsavedDraft(key));
      if (!messagesChanged && !draftChanged) return;
      if (draftChanged && current.attachmentIds.length) {
        const attachments = ctx.conversation.resolveDraftAttachments(current.attachmentIds);
        if (attachments.length !== current.attachmentIds.length || attachments.length > SAVED_FILE_LIMITS.count
          || attachments.some(item => item.file.size > SAVED_FILE_LIMITS.bytes)
          || attachments.reduce((sum, item) => sum + item.file.size, 0) > SAVED_FILE_LIMITS.totalBytes) throw new Error(nativeCopy().recoveryAttachmentLimit);
        draft.attachments = await Promise.all(attachments.map(async item => {
          if (savedFiles.has(item.id)) return { id: item.id, kind: item.kind };
          let serialized = files.get(item.file);
          if (!serialized) {
            serialized = serializeSavedFile(item.file, abort.signal).catch(error => { files.delete(item.file); throw error; });
            files.set(item.file, serialized);
          }
          return { id: item.id, kind: item.kind, file: await serialized };
        }));
        if (disposed || !restored || refreshQueued) return;
        if (input.state.getSnapshot().draftRev !== current.draftRev || draftKey() !== key) { wanted = true; return; }
      }
      const pending: Request = { id: crypto.randomUUID(), mode: 'write', timer: setTimeout(() => failWrite(pending), timeoutMs),
        ...(draftChanged ? { draftKey: key, attachmentIds: [...current.attachmentIds] } : {}), ...(messagesChanged ? { messageKey } : {}) };
      request = pending;
      publish({ type: 'recovery-write', sessionId, requestId: pending.id,
        ...(messagesChanged ? { conversation: data } : {}), ...(draftChanged ? { draft } : {}) });
    } catch (error) {
      warn(error instanceof Error && error.message === nativeCopy().recoveryAttachmentLimit ? error.message : nativeCopy().recoverySaveFailed);
      settleCheckpoints(new Error(nativeCopy().recoverySaveFailed));
    }
    finally {
      busy = false;
      if (refreshQueued && !request) startRead();
      else if (checkpoints.size && !request && hasUnsavedDraft()) void flush();
      else if (wanted && !request) schedule();
      settleCheckpoints();
    }
  }
  const applyRead = async (current: Request, value: Record<string, unknown>) => {
    await ctx.conversation.input.attachmentsReady?.(binding!.ctx);
    if (disposed || request !== current) return;
    const saved = value.draft;
    if (saved !== undefined && !validSavedComposerDraft(saved)) throw new Error(nativeCopy().recoveryReadFailed);
    const before = input.state.getSnapshot();
    const initial = !current.refreshId;
    const sameAsSaved = isPlainDraft(before)
      && before.draft === (saved?.text ?? '')
      && JSON.stringify(before.attachmentIds) === JSON.stringify(saved?.attachments?.map(item => item.id) ?? []);
    const hasSavedDraft = Boolean(saved && (saved.text || saved.attachmentCount));
    const untouchedEmpty = !before.draft && !before.attachmentIds.length && before.draftRev === initialRevision
      && before.phase === 'plain' && !before.occurrences.length;
    // DSH can hydrate its own older draft before the shared working set replies.
    // Ordinary recovery never replaces either that value or new user input.
    // An explicit suspend instead preserves the visible input and saves it after
    // this read establishes the storage baseline.
    if (initial && hasSavedDraft && !sameAsSaved && !untouchedEmpty && !preserveVisibleForCheckpoint()) throw new Error(nativeCopy().recoveryInputChanged);
    const ownsInput = restoredProof && before.draft === restoredProof.draft && before.draftRev === restoredProof.draftRev
      && JSON.stringify(before.attachmentIds) === JSON.stringify(restoredProof.attachmentIds);
    let replaced = false;
    if (!initial && !ownsInput && !untouchedEmpty && !sameAsSaved && !preserveVisibleForCheckpoint())
      throw new Error(nativeCopy().recoveryInputChanged);
    if (!initial && ownsInput && (before.draft !== (saved?.text ?? '')
      || JSON.stringify(before.attachmentIds) !== JSON.stringify(saved?.attachments?.map(item => item.id) ?? []))) {
      if (!input.discardRestoredDraft(restoredProof!)) throw new Error(nativeCopy().recoveryInputChanged);
      replaced = true;
    }
    const latest = input.state.getSnapshot();
    if (saved && (saved.text || saved.attachmentCount) && !latest.draft && !latest.attachmentIds.length
      && latest.phase === 'plain' && (replaced || latest.draftRev === initialRevision)) {
      await ctx.conversation.restoreSubmissionDraft(sessionId, saved.text,
        (saved.attachments ?? []).map(item => ({ id: item.id, kind: item.kind, file: restoreSavedFile(item.file) })));
    }
    if (disposed || request !== current) return;
    const after = input.state.getSnapshot();
    // Only our own restored value is replaceable by a later handoff refresh.
    if (!initial || !before.draft && !before.attachmentIds.length && before.draftRev === initialRevision
      || saved && after.draft === saved.text && JSON.stringify(after.attachmentIds) === JSON.stringify(saved.attachments?.map(item => item.id) ?? []))
      restoredProof = { draft: after.draft, draftRev: after.draftRev, attachmentIds: [...after.attachmentIds] };
    savedFiles = new Set(saved?.attachments?.map(item => item.id) ?? []);
    previousDraft = saved ? JSON.stringify([saved.text, saved.attachments?.map(item => item.id) ?? []]) : '';
    finishRequest(current); readFailures = 0; warned = false;
    if (refreshQueued) { startRead(); return; }
    restored = true; unblockInput(); ready(true, undefined, current.refreshId);
    refreshId = undefined; settleCheckpoints(); if (checkpoints.size) void flush(); else schedule();
  };
  const stopSource = source.subscribe(schedule), stopInput = input.state.subscribe(schedule), stopSession = binding.session.subscribe(schedule);
  const resume = () => {
    if (disposed || document.visibilityState === 'hidden') return;
    if (!restored && !request) { readFailures = 0; clearTimeout(retry); retry = undefined; startRead(); }
    else if (restored && !request) { writeFailures = 0; clearTimeout(retry); retry = undefined; schedule(); }
  };
  const background = () => { if (document.visibilityState === 'hidden') void flush(); else resume(); };
  document.addEventListener('visibilitychange', background); window.addEventListener('online', resume); window.addEventListener('focus', resume);
  startRead();
  return {
    receive(value: Record<string, unknown>) {
      if (disposed) return;
      if (value.type === 'recovery-refresh' && typeof value.requestId === 'string') {
        if (refreshId && refreshId !== value.requestId) ready(false, nativeCopy().recoveryRefreshRetired);
        refreshId = value.requestId; readFailures = 0; restored = false; refreshQueued = true; blockInput();
        clearTimeout(retry); retry = undefined;
        // A received draft can already be inside DSH's async restore. Let that
        // settle before rereading, so two restores never mutate the same input.
        if (request?.mode === 'read' && !request.replied) finishRequest(request);
        if (!request && !busy) startRead();
        return;
      }
      const current = request;
      if (value.type !== 'recovery-result' || typeof value.requestId !== 'string' || !current || current.id !== value.requestId || current.replied) return;
      current.replied = true;
      if (current.mode === 'read') {
        if (value.accepted !== true) { failRead(current); return; }
        hydrating = true;
        void applyRead(current, value).catch(error => {
          const changed = error instanceof Error && error.message === nativeCopy().recoveryInputChanged;
          if (!disposed && request === current) failRead(current, changed ? error.message : nativeCopy().recoveryReadFailed, !changed);
        }).finally(() => { hydrating = false; if (!disposed && !request && refreshQueued) startRead(); });
      } else {
        if (value.accepted !== true) { failWrite(current); return; }
        finishRequest(current); writeFailures = 0; warned = false;
        if (current.draftKey !== undefined) { previousDraft = current.draftKey; savedFiles = new Set(current.attachmentIds); }
        if (current.messageKey !== undefined) previousMessages = current.messageKey;
        settleCheckpoints();
        if (refreshQueued) startRead();
        else if (checkpoints.size) void flush();
        else schedule();
      }
    },
    checkpoint() {
      if (disposed) return Promise.reject(new Error(nativeCopy().recoveryNotReady));
      const key = draftKey();
      if (!key) return Promise.reject(new Error(nativeCopy().recoveryNotReady));
      if (!restored) {
        const value = input.state.getSnapshot();
        if (!value.draft && !value.attachmentIds.length) return Promise.resolve();
      }
      return new Promise<void>((resolve, reject) => {
        const pending = { key, resolve, reject, timer: setTimeout(() => { checkpoints.delete(pending); reject(new Error(nativeCopy().recoverySaveFailed)); }, timeoutMs + 1_000) };
        checkpoints.add(pending);
        if (!restored && !request && !busy) { readFailures = 0; startRead(); }
        settleCheckpoints();
        if (checkpoints.size) void flush();
      });
    },
    dispose() {
      disposed = true; abort.abort(); clearTimeout(timer); clearTimeout(retry); if (request) finishRequest(request);
      settleCheckpoints(new Error(nativeCopy().recoveryRefreshRetired));
      stopSource(); stopInput(); stopSession(); document.removeEventListener('visibilitychange', background);
      window.removeEventListener('online', resume); window.removeEventListener('focus', resume); unblockInput();
    },
  };
}

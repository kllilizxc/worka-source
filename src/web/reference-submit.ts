import { ui } from './ui-copy';
import { rpc as defaultRpc, type WorkbenchRpc } from './api';
import type { ReferenceSendRequest, ReferenceSendResult } from '../reference-send-contract';
import { recordReferenceDiagnostic, type ReferenceDiagnostic } from './reference-diagnostics';

/** Deliver the captured message; editor saving state does not control conversation admission. */
export async function submitReference(request: ReferenceSendRequest, signal?: AbortSignal, rpc: WorkbenchRpc = defaultRpc): Promise<ReferenceSendResult> {
  const frozen = structuredClone(request);
  const trace = (status: ReferenceDiagnostic['status']) => {
    for (const reference of frozen.references) recordReferenceDiagnostic({ stage: 'submission', status,
      referenceId: reference.referenceId, requestId: frozen.requestId, sessionId: frozen.sessionId,
      attachmentImageCount: frozen.delivery.attachments.filter(part => part.type === 'image').length });
  };
  let started = false;
  try {
    if (signal?.aborted) throw new Error(ui("发送已取消"));
    const { noteIds: _noteIds, nextStep, replyPreview: _replyPreview, ...input } = frozen;
    started = true;
    trace('started');
    const result = nextStep
      ? await rpc('suggestion.send', { desktopId: frozen.desktopId, sessionId: frozen.sessionId, locale: input.locale,
        requestId: frozen.requestId, text: frozen.text,
        delivery: frozen.delivery, candidate: { id: nextStep.id, command: nextStep.command, token: nextStep.token } }, { signal })
      : await rpc('conversation.reference.submit', input, { signal });
    const state = result.state === 'prepared' ? 'unknown' : result.state;
    trace(state);
    return { state,
      ...('message' in result && typeof result.message === 'string' ? { message: result.message } : {}) };
  } catch (cause) {
    trace(started ? 'unknown' : 'failed');
    return { state: started ? 'unknown' : 'failed', message: cause instanceof Error ? cause.message : ui("消息未能发送，请重试") };
  }
}

/** Owns in-flight bridge work independently of React listener re-renders. */
export class ReferenceSendCoordinator {
  private active = new Map<string, { controller: AbortController; input: string; result: Promise<ReferenceSendResult> }>();
  run(request: ReferenceSendRequest, submit: (request: ReferenceSendRequest, signal: AbortSignal) => Promise<ReferenceSendResult>) {
    const frozen = structuredClone(request);
    const key = JSON.stringify([frozen.desktopId, frozen.sessionId, frozen.requestId]);
    const input = JSON.stringify(frozen);
    const existing = this.active.get(key);
    if (existing) return existing.input === input ? existing.result
      : Promise.resolve<ReferenceSendResult>({ state: 'failed', message: ui("同一发送请求的内容已改变") });
    const controller = new AbortController();
    const result = Promise.resolve().then(() => controller.signal.aborted
      ? { state: 'failed' as const, message: ui("发送已取消") }
      : submit(frozen, controller.signal)).catch(() => ({ state: 'unknown' as const }));
    this.active.set(key, { controller, input, result });
    void result.finally(() => { if (this.active.get(key)?.result === result) this.active.delete(key); });
    return result;
  }
  cancel(request: Pick<ReferenceSendRequest, 'desktopId' | 'sessionId' | 'requestId'>) {
    this.active.get(JSON.stringify([request.desktopId, request.sessionId, request.requestId]))?.controller.abort();
  }
  cancelPending() { for (const item of this.active.values()) item.controller.abort(); }
}

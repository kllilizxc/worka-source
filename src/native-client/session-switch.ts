import type { Context } from '@deepseek-ai/cordis';
import type { SessionId } from '@deepseek-ai/dsh-session/types';
import type { ISessions, SessionReference, SessionRetainOptions } from '@deepseek-ai/dsh-api-session-controller/client';
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client';
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client';
import type { SessionSwitch, SessionContinuation } from '../session-switch-contract';
import { nativeConnectionId, scopedDraftStorage } from '../../vendor/dsh-conversation/src/client/storage-scope';
import { nativeCopy } from './messages';

/** Remember verified continuations and announced failures per runtime context so re-opening a session never re-flashes. */
const completedByContext = new WeakMap<object, Set<string>>();
const announcedByContext = new WeakMap<object, Set<string>>();
const CONTINUATION_HOP_TIMEOUT_MS = 8_000;
const MAX_CONTINUATION_HOPS = 32;

function continuationStorage(): Storage | undefined {
  try {
    if (typeof localStorage === 'undefined') return undefined;
    return scopedDraftStorage(localStorage, nativeConnectionId());
  } catch { return undefined; }
}

function hasContinuationReceipt(from: string, to: string): boolean {
  try {
    return Boolean(continuationStorage()?.getItem(`worka.conversation.continued:${from}:${to}`));
  } catch { return false; }
}

function recordContinuationReceipt(from: string, to: string) {
  try {
    continuationStorage()?.setItem(`worka.conversation.continued:${from}:${to}`, 'done');
  } catch { /* Quota or private mode; runtime context still deduplicates. */ }
}

function hasFailureReceipt(sessionId: string, operationId: string): boolean {
  try {
    return Boolean(continuationStorage()?.getItem(`worka.conversation.switchFailed:${sessionId}:${operationId}`));
  } catch { return false; }
}

function recordFailureReceipt(sessionId: string, operationId: string) {
  try {
    continuationStorage()?.setItem(`worka.conversation.switchFailed:${sessionId}:${operationId}`, 'done');
  } catch { /* Quota or private mode; runtime context still deduplicates. */ }
}

/** The native menu keeps owning selection; only a committed host continuation changes the visible binding. */
export type ModelSwitchWatch = (() => void) & { pending(): Promise<void> | undefined };

export function watchModelSwitch(ctx: Context, id: string, selected: () => boolean): ModelSwitchWatch {
  const sessions = ctx.sessions as unknown as ISessions;
  const binding = sessions.binding(id as SessionId);
  const projections = binding?.session.projections;
  if (!binding || !projections) return Object.assign(() => {}, { pending: () => undefined });
  let completedKeys = completedByContext.get(ctx as object);
  if (!completedKeys) { completedKeys = new Set<string>(); completedByContext.set(ctx as object, completedKeys); }
  let announcedKeys = announcedByContext.get(ctx as object);
  if (!announcedKeys) { announcedKeys = new Set<string>(); announcedByContext.set(ctx as object, announcedKeys); }
  const operation = projections.faceOf('workaSessionSwitch'), origin = projections.faceOf('workaContinuation');
  const initial = operation.getSnapshot() as SessionSwitch | null;
  if (initial?.phase === 'failed' && initial.error) {
    announcedKeys.add(`${id}:${initial.id}:${initial.error}`);
    recordFailureReceipt(id, initial.id);
  }
  const input = ctx.conversation.input.for(binding.ctx);
  const abort = new AbortController();
  let running = false, completed = '';
  let inflight: Promise<void> | undefined;
  let block: {reason:string} | undefined;
  const clear = () => {
    if (block && ctx.conversation.blocks.storeFor(id as SessionId).getSnapshot() === block) ctx.conversation.blocks.set(id as SessionId, undefined);
    block = undefined;
  };
  const freeze = (reason: string) => {
    if (block?.reason === reason) return;
    block = {reason}; ctx.conversation.blocks.set(id as SessionId, block);
  };
  const usingContinuation = <T>(target: string, use: (reference: SessionReference) => T | Promise<T>): Promise<T> => {
    // The durable continuation is authority for this exact ordinary identity.
    // Cold catalogs omit archived predecessors; acquisition still lets the Host
    // validate their history without creating or unarchiving a Session.
    const preparedSessions = sessions as ISessions & {
      retainPreparedSession?: (id: SessionId, options: SessionRetainOptions) => SessionReference;
    };
    const hopAbort = new AbortController();
    const onParentAbort = () => hopAbort.abort(abort.signal.reason);
    if (abort.signal.aborted) hopAbort.abort(abort.signal.reason);
    else abort.signal.addEventListener('abort', onParentAbort, { once: true });
    const timer = setTimeout(() => hopAbort.abort(new Error(nativeCopy().switchFailed)), CONTINUATION_HOP_TIMEOUT_MS);
    timer.unref?.();
    const cleanup = () => {
      clearTimeout(timer);
      abort.signal.removeEventListener('abort', onParentAbort);
    };
    const options = {source:'controllerOperation' as const,signal:hopAbort.signal};
    let reference: SessionReference | undefined;
    try {
      reference = preparedSessions.retainPreparedSession?.(target as SessionId, options);
      if (!reference) return sessions.using(target as SessionId, options, use).finally(cleanup);
    } catch (error) {
      cleanup();
      return Promise.reject(error);
    }
    const retained = reference;
    return (async () => {
      try {
        await retained.ready;
        abort.signal.throwIfAborted();
        return await use(retained);
      } finally {
        cleanup();
        retained.release();
      }
    })();
  };
  const restore = async (
    rootTarget: string,
    checkLocalCandidate?: (excludeSessionId: string) => Promise<boolean>,
    directSource?: string,
  ): Promise<void> => {
    if (checkLocalCandidate) {
      const hasCandidate = await checkLocalCandidate(rootTarget);
      abort.signal.throwIfAborted();
      if (!hasCandidate) {
        if (directSource) recordContinuationReceipt(directSource, rootTarget);
        return;
      }
      if (selected() && (!directSource || !hasContinuationReceipt(directSource, rootTarget))) {
        freeze(nativeCopy().switchDraft);
      }
    }
    const walk = async (cur: string, visited: Set<string>, depth: number): Promise<void> => {
      if (visited.has(cur) || depth >= MAX_CONTINUATION_HOPS) throw new Error(nativeCopy().switchFailed);
      visited.add(cur);
      await usingContinuation(cur, async reference => {
        const previous = reference.binding.session.projections.faceOf('workaContinuation').getSnapshot() as SessionContinuation | null;
        if (!previous || hasContinuationReceipt(previous.sourceSessionId, cur)) return;
        try {
          await usingContinuation(previous.sourceSessionId, async () => {
            await walk(previous.sourceSessionId, visited, depth + 1);
            abort.signal.throwIfAborted();
            if (cur === rootTarget) await ctx.conversation.continueDraft(previous.sourceSessionId, cur);
            else await ctx.conversation.continueDraft(previous.sourceSessionId, cur, { intermediate: true });
          });
        } catch (error) {
          if (cur === rootTarget) throw error;
        }
      });
    };
    await walk(rootTarget, new Set(), 0);
  };
  const refresh = () => {
    if (abort.signal.aborted || !selected()) return;
    const state = operation.getSnapshot() as SessionSwitch | null;
    const previous = origin.getSnapshot() as SessionContinuation | null;
    if (state && !['completed','failed'].includes(state.phase)) {
      freeze(state.error ? `${nativeCopy().switchFailed}${state.error}`
        : state.phase === 'waiting' ? nativeCopy().switchWaiting
        : state.phase === 'summarizing' ? nativeCopy().switchSummarizing
        : state.phase === 'starting' ? nativeCopy().switchStarting
        : state.phase === 'committing' ? nativeCopy().switchCommitting : nativeCopy().switchPreparing);
    }
    const error = state?.error;
    const errorKey = error && state ? `${id}:${state.id}:${error}` : '';
    if (errorKey && !announcedKeys.has(errorKey) && !(state?.phase === 'failed' && hasFailureReceipt(id, state.id))) {
      announcedKeys.add(errorKey);
      if (state?.phase === 'failed') recordFailureReceipt(id, state.id);
      input.notify('error', `${nativeCopy().switchFailed}${error}`);
    }
    if (state && !['completed','failed'].includes(state.phase)) return;
    const liveSwitch = state?.phase === 'completed';
    const target = liveSwitch ? state.targetSessionId : previous ? id : undefined;
    const key = target ? `${target}:${previous?.operationId ?? state?.id}` : '';
    if (!target || completed === key || completedKeys.has(key)) { if (!running) clear(); return; }
    if (running) return;
    // A completed host switch can precede the original prompt's queue receipt.
    // Let the native send settle before suspendDraft snapshots its owner.
    const draft = input.state.getSnapshot();
    if (draft.phase !== 'plain' || draft.draftTransferPending) {
      freeze(nativeCopy().switchDraft);
      return;
    }
    running = true;
    const sourceId = liveSwitch ? id : previous?.sourceSessionId;
    const checkLocalCandidate = !liveSwitch && typeof ctx.conversation.hasContinuationDraftCandidate === 'function'
      ? ctx.conversation.hasContinuationDraftCandidate.bind(ctx.conversation)
      : undefined;
    if (!checkLocalCandidate && (!sourceId || !hasContinuationReceipt(sourceId, target))) {
      freeze(nativeCopy().switchDraft);
    }
    const task = restore(target, checkLocalCandidate, previous?.sourceSessionId).then(() => {
      if (!abort.signal.aborted && selected()) {
        completed = key;
        completedKeys.add(key);
        if (target !== id) {
          (ctx.layout as { beginNavigation?(): AbortSignal } | undefined)?.beginNavigation?.();
          ctx.uiWorkspace.openSession(target as SessionId);
        }
      }
    }).catch(error => {
      if (!abort.signal.aborted && selected()) input.notify('error', `${nativeCopy().switchDraftFailed}${error instanceof Error ? error.message : String(error)}`);
    }).finally(() => { if (inflight === task) inflight = undefined; clear(); running = false; });
    inflight = task;
  };
  const stopOperation = operation.subscribe(refresh), stopOrigin = origin.subscribe(refresh), stopInput = input.state.subscribe(refresh);
  window.addEventListener('focus', refresh); window.addEventListener('online', refresh);
  refresh();
  const dispose = () => { abort.abort(); inflight = undefined; stopOperation(); stopOrigin(); stopInput(); window.removeEventListener('focus',refresh); window.removeEventListener('online',refresh); clear(); };
  return Object.assign(dispose, { pending: () => inflight });
}

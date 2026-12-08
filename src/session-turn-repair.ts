import type { Session, SessionEvent } from '@deepseek-ai/dsh-session';
import { isWorkaContextMarker, workaMarker, workaRequestId } from './message-source';

export interface OpenRequestTurn { readonly turn: number; readonly step?: number }
export interface OpenRequestTurnScanner {
  push(events: Iterable<SessionEvent>): boolean;
  finish(): OpenRequestTurn | undefined;
}
const int = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

function requestId(source: SessionEvent & { type: 'user/message' }): string | undefined {
  const from = source.data.source;
  if (from.kind === 'user' && 'rpcId' in from && typeof from.rpcId === 'string') return from.rpcId;
  return workaRequestId(from);
}

/**
 * Stream events in O(1) memory to match one still-open native turn to exactly
 * one durable Worka request, excluding shared turns, pre-start inbox inputs
 * and stale runs.
 */
export function createOpenRequestTurnScanner(expectedRequestId: string, afterSeq = -1): OpenRequestTurnScanner {
  // DSH can persist admitted messages either immediately before turn/start or
  // within the turn. Carry only the next turn's pre-start inputs; never use a
  // message from a completed turn to prove ownership of a later one.
  type Inputs = { targetCount: number; mixed: boolean };
  let queued: Inputs = { targetCount: 0, mixed: false };
  let current: ({ turn: number; step?: number } & Inputs) | undefined;
  let invalid = false;
  return {
    push(events) {
      if (invalid) return false;
      for (const event of events) {
        if (event.type === 'turn/start') {
          if (current || !int(event.data.turn)) { invalid = true; return false; }
          current = { turn: event.data.turn, ...queued };
          queued = { targetCount: 0, mixed: false };
          continue;
        }
        if (event.type === 'turn/end') {
          if (!current || current.turn !== event.data.turn) { invalid = true; return false; }
          current = undefined;
          queued = { targetCount: 0, mixed: false };
          continue;
        }
        if (event.type === 'user/message') {
          const id = requestId(event);
          const source = event.data.source;
          const marker = workaMarker(source);
          const injected = source.kind === 'runtime-context'
            || isWorkaContextMarker(marker);
          const inputs = current ?? queued;
          if (id === expectedRequestId) {
            if (Number(event.seq) > afterSeq) inputs.targetCount++;
          } else if (!injected) {
            inputs.mixed = true;
          }
          continue;
        }
        if (!current) continue;
        if (event.type === 'step/start') {
          if (current.step !== undefined || event.data.turn !== current.turn || !int(event.data.step)) { invalid = true; return false; }
          current.step = event.data.step;
        }
        if (event.type === 'step/end') {
          if (current.step !== event.data.step || event.data.turn !== current.turn) { invalid = true; return false; }
          current.step = undefined;
        }
      }
      return true;
    },
    finish() {
      if (invalid || !current || current.targetCount !== 1 || current.mixed) return undefined;
      return { turn: current.turn, ...(current.step === undefined ? {} : { step: current.step }) };
    },
  };
}

/**
 * Match one still-open native turn to exactly one durable Worka request. This
 * deliberately excludes shared turns, pre-start inbox inputs and stale runs.
 * Nothing is inferred from message text, provider output or elapsed time.
 */
export function openRequestTurn(events: readonly SessionEvent[], expectedRequestId: string, afterSeq = -1): OpenRequestTurn | undefined {
  const scanner = createOpenRequestTurnScanner(expectedRequestId, afterSeq);
  return scanner.push(events) ? scanner.finish() : undefined;
}

/**
 * Only call under the native Agent's exclusive idle maintenance boundary.
 * Close an open step before the turn, exactly as the native log's lifecycle
 * nesting requires. The caller flushes and re-reads the durable result.
 */
export function abortOrphanedNativeTurn(session: Session, open: OpenRequestTurn): void {
  if (open.step !== undefined) session.append('step/end', { turn: open.turn, step: open.step });
  session.append('turn/end', { turn: open.turn, reason: { kind: 'aborted', reason: { kind: 'disposed' } } });
}

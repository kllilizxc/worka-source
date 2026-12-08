import { workaMarker } from './message-source';
import { transcriptText } from './memory-transcript';
import type { LlmFailure } from '@deepseek-ai/dsh-llm';
import { nativeTurnFailure } from './model-retry';

type Event = { type: string; data: any };
type Turn = { answer?: string; reason?: string; failure?: LlmFailure; afterTool?: boolean; foreign?: boolean };

/**
 * A timed native question can outlive its original turn. Follow only its
 * callId into the later answer turn, never a conversation's unrelated input.
 * An unknown projection is conservative: a question may still be answerable.
 */
export function homeWorkerQuestionOutcome(events: readonly Event[], requestId: string, active: ReadonlySet<string> | undefined) {
  let current: number | undefined, original: number | undefined, latestAnswer: number | undefined;
  const owned = new Set<number>(), questions = new Set<string>(), turns = new Map<number, Turn>();
  const turn = (id: number) => { let value = turns.get(id); if (!value) turns.set(id, value = {}); return value; };
  for (const event of events) {
    const data = event.data;
    if (event.type === 'turn/start') current = data.turn;
    if (event.type === 'user/message' && current !== undefined) {
      const source = data.source;
      const request = source?.kind === 'user' ? source.rpcId : workaMarker(source)?.replace(/^workbench\//, '');
      if (request === requestId) { original = current; owned.add(current); }
      else if (source?.kind === 'user-question-reply' && questions.has(String(source.callId))) {
        owned.add(current); latestAnswer = current;
      } else if (source?.kind !== 'runtime-context' && !(source?.kind === 'worka'
        && (workaMarker(source)?.startsWith('workbench/context/') || workaMarker(source)?.startsWith('workbench/task/')))) {
        turn(current).foreign = true;
      }
    }
    if (typeof data?.turn === 'number' && owned.has(data.turn)) {
      const currentTurn = turn(data.turn);
      if (event.type === 'tool/call' && data.name === 'ask_user_question' && data.callId) questions.add(String(data.callId));
      if (event.type === 'tool/ptc-dispatch' && data.name === 'ask_user_question' && data.subCallId) questions.add(String(data.subCallId));
      if (event.type === 'assistant/message') {
        currentTurn.answer = transcriptText(data.message.content);
        currentTurn.afterTool = data.message.content.some((part: {type?:string}) => part.type === 'tool-call');
      }
      if (event.type === 'tool/call' || event.type === 'tool/result') currentTurn.afterTool = true;
      if (event.type === 'turn/end') {
        currentTurn.reason = data.reason.kind;
        if (currentTurn.reason === 'aborted' && data.reason.reason?.kind === 'disposed') currentTurn.reason = 'interrupted';
        currentTurn.failure = nativeTurnFailure(data.reason);
        if (currentTurn.failure) currentTurn.reason = 'error';
      }
    }
    if (event.type === 'turn/end') current = undefined;
  }
  if (original === undefined || !questions.size) return;
  // While the original turn is still running, its own native wait must keep
  // ownership; only a finished turn can transition to a continued question.
  if (!turns.get(original)?.reason) return;
  // A question asked in a batch containing another request cannot be assigned
  // safely to either request, even if its later answer turn is unambiguous.
  if (turns.get(original)?.foreign) return { reason: 'needs-input' as const, text: '' };
  if (active === undefined || [...questions].some(id => active.has(id))) return { reason: 'needs-input' as const, text: '' };
  if (latestAnswer === undefined) return;
  const result = turns.get(latestAnswer)!;
  // A batched unrelated human message makes the reply's ownership ambiguous.
  if (result.foreign) return { reason: 'needs-input' as const, text: '' };
  if (!result.reason) return { running: true as const, text: '' };
  // A final tool event has no subsequent visible assistant reply; do not
  // misrepresent earlier prose as the result of that tool.
  return { reason: result.reason, text: result.afterTool ? '' : result.answer ?? '', ...(result.failure ? { failure: result.failure, error: result.failure.message } : {}) };
}

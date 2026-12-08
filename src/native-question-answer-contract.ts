/** Presentation-only receipt from the canonical native question composer.
 * Answers, drafts and authority remain with its original Session. */
export const NATIVE_QUESTION_ANSWER_EVENT = 'worka-native-question-answer';
export type NativeQuestionAnswer = {
  sessionId: string;
  key: string;
  callId?: string;
  channel: 'waterfall' | 'rpc';
  hasChoice: boolean;
};
export function validNativeQuestionAnswer(value: unknown): value is NativeQuestionAnswer {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  const text = (field: unknown, limit: number) => typeof field === 'string' && field.length > 0 && field.length <= limit;
  return text(item.sessionId, 1024) && text(item.key, 2048)
    && (item.callId === undefined || text(item.callId, 1024))
    && (item.channel === 'waterfall' || item.channel === 'rpc') && typeof item.hasChoice === 'boolean';
}

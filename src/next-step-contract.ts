/** A command is the whole visible request, never a clipped label for a longer prompt. */
export const NEXT_STEP_COMMAND_MAX = 240;
export function validNextStepCommand(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value === value.trim()
    && !/[\r\n\u2028\u2029]/.test(value) && [...value].length <= NEXT_STEP_COMMAND_MAX;
}

/** Only a Worka command crosses this boundary; third-party reply drafts never do. */
export type ComposerNextStep = {
  id: string;
  desktopId: string;
  sessionId: string;
  command: string;
  token: string;
  noteId?: string;
  sourceLabel?: string;
};
export function parseComposerNextStep(value: unknown): ComposerNextStep | undefined {
  if (!value || typeof value !== 'object') return;
  const row = value as Record<string, unknown>;
  if (typeof row.id !== 'string' || !row.id || row.id.length > 1024
    || typeof row.desktopId !== 'string' || !row.desktopId || row.desktopId.length > 1024
    || typeof row.sessionId !== 'string' || !row.sessionId || row.sessionId.length > 1024
    || !validNextStepCommand(row.command)
    || typeof row.token !== 'string' || !row.token || row.token.length > 8192) return;
  const noteId = typeof row.noteId === 'string' && row.noteId && row.noteId.length <= 1024 ? row.noteId : undefined;
  const sourceLabel = typeof row.sourceLabel === 'string' && row.sourceLabel.trim() && row.sourceLabel.length <= 80 ? row.sourceLabel.trim() : undefined;
  return {
    id: row.id,
    desktopId: row.desktopId,
    sessionId: row.sessionId,
    command: row.command,
    token: row.token,
    ...(noteId ? { noteId } : {}),
    ...(sourceLabel ? { sourceLabel } : {}),
  };
}

export type NextStepScope = { desktopId: string; sessionId?: string; noteId?: string };
export type NextStepCandidate = ComposerNextStep;
export type NextStepSubmission = { requestId: string; sessionId: string; edited?: boolean; submittedText?: string };

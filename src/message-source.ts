import type { ContextFormed, MessageSourceMap } from '@deepseek-ai/dsh-llm';

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'runtime-context': { kind: 'runtime-context' } & ContextFormed;
    worka: { kind: 'worka'; marker: string;
      initialization?: true;
      noteMessage?: {sourceNoteId:string; sourceNoteName:string; userApproved:true};
      sessionMessage?: import('./session-communication').SessionMessage;
      modelSwitch?: import('./session-switch-contract').SessionSwitch;
      continuation?: import('./session-switch-contract').SessionContinuation;
    } & ContextFormed;
  }
}
/** Producer identity is separate from human input and from a particular operation marker. */
export function workaSource(marker: string): MessageSourceMap['worka'] {
  return { kind: 'worka', marker };
}
/** Only the current Worka producer supplies a Worka marker. */
export function workaMarker(source: unknown): string | undefined {
  if (!source || typeof source !== 'object' || !('kind' in source)) return;
  if (source.kind === 'worka' && 'marker' in source && typeof source.marker === 'string') return source.marker;
}

export function isWorkaContextMarker(marker: string | undefined): boolean {
  return marker === 'workbench/context'
    || Boolean(marker?.startsWith('workbench/context/'))
    || Boolean(marker?.startsWith('workbench/record/'))
    || Boolean(marker?.startsWith('workbench/task/'));
}

export function workaRequestId(source: unknown): string | undefined {
  const marker = workaMarker(source);
  if (!marker?.startsWith('workbench/') || isWorkaContextMarker(marker)) return undefined;
  const id = marker.slice('workbench/'.length);
  return id || undefined;
}

/** Passive context injected into next-step waits for a future turn instead of waking one. */
export function isWakingStepMessage(message: { readonly source: { readonly kind: string } }): boolean {
  const { kind } = message.source;
  if (kind === 'user' || kind === 'user-question-reply' || kind === 'agent-message') return true;
  return workaRequestId(message.source) !== undefined;
}

export function hasQueuedInboxInput(inbox: {
  readonly nextTurn?: readonly unknown[];
  readonly nextStep?: readonly { readonly source: { readonly kind: string } }[];
} | undefined): boolean {
  if (!inbox) return false;
  return (inbox.nextTurn?.length ?? 0) > 0 || (inbox.nextStep?.some(isWakingStepMessage) ?? false);
}

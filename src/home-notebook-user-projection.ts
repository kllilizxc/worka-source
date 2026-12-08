import { hideHomeNotebook } from './home-notebook-text';
import { workaMarker } from './message-source';
import { isHomeFinalCut, isSupersededTurnMessage } from './native-client/home-presentation';

export const privateHomeNotebookContext = (source: unknown): boolean =>
  workaMarker(source)?.startsWith('workbench/context/home-notebook/') === true;

/** Host consumers use the same cut for any turn's final assistant message. */
export function assistantUserText(text: string | readonly string[], final: boolean, live = false): string {
  const raw = typeof text === 'string' ? text : text.filter(Boolean).join('\n');
  // A silent tail can cancel the answer-start signal. Still parse marked
  // earlier messages; the shared parser preserves literal code examples.
  return final || live || raw.includes('<worka:answer>') ? hideHomeNotebook(raw, final) : raw;
}

/** Project the latest message conservatively until final-message metadata catches up. */
export function assistantEventText(text: string | readonly string[], context: { final: import('./home-notebook-final').HomeFinalMessages }, turn: number, seq?: number): string {
  const state = context.final.turns[String(turn)];
  const final = isHomeFinalCut(state, seq);
  const nonFinal = isSupersededTurnMessage(state, seq);
  return assistantUserText(text, final, !final && !nonFinal);
}

import type {Context} from '@deepseek-ai/cordis';
import type {ConversationNodeDefinition} from '@deepseek-ai/dsh-client-ui-conversation/client';

declare module '@deepseek-ai/dsh-client-ui-conversation/client' {
  interface ConversationTurnDataMap { 'worka-setup-output': {ready: boolean} }
}
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
/** Real prose, a user question, or a terminal turn replaces the setup placeholder. */
export function isSetupOutput(event: {type: string; data: unknown}): boolean {
  if (event.type === 'turn/end') return true;
  if (!record(event.data)) return false;
  if (event.type === 'tool/call') {
    if (event.data.name === 'ask_user_question' || event.data.name === 'session.input.request') return true;
    if (typeof event.data.arguments !== 'string') return false;
    try {
      const input: unknown = JSON.parse(event.data.arguments);
      if (!record(input)) return false;
      if (event.data.name === 'workbench') return input.method === 'session.input.request';
      if (event.data.name !== 'relay_codex_activity' || !record(input.activity) || input.activity.type !== 'dynamicToolCall') return false;
      const activity = input.activity;
      if (activity.title === 'dsh / ask_user_question' || activity.title === 'dsh / session.input.request') return true;
      if (activity.title !== 'dsh / workbench' || typeof activity.input !== 'string') return false;
      const workbench: unknown = JSON.parse(activity.input);
      return record(workbench) && workbench.method === 'session.input.request';
    } catch { return false; }
  }
  if (event.type === 'assistant/live-chunk' && record(event.data.chunk)) {
    const chunk = event.data.chunk;
    return chunk.type === 'text-delta' && typeof chunk.text === 'string' && !!chunk.text.trim();
  }
  if (event.type === 'assistant/message' && record(event.data.message) && Array.isArray(event.data.message.content)) {
    return event.data.message.content.some(block => record(block) && block.type === 'text' && typeof block.text === 'string' && !!block.text.trim());
  }
  return false;
}
type State = {turn: number; ready: boolean};
const outputDefinition: ConversationNodeDefinition<State> = {
  kind: 'worka-setup-output',
  match(event) {
    const data: unknown = event.data;
    const turn = record(data) ? data.turn : undefined;
    if (typeof turn !== 'number') return null;
    if (event.type === 'turn/start') return {id: String(turn), role: 'start'};
    if (event.type === 'turn/end' || event.type === 'assistant/message' || event.type === 'assistant/live-chunk' || event.type === 'tool/call') return {id: String(turn), role: 'update'};
    return null;
  },
  start(_context, match) { return {turn: (match.event.data as {turn: number}).turn, ready: isSetupOutput(match.event)}; },
  update(context, match) { return context.state.ready || !isSetupOutput(match.event) ? context.state : {...context.state, ready: true}; },
  buildLocationData(context, scope, previous) {
    const state = context.state;
    if (scope !== 'turn' || !state) return null;
    if (previous?.kind === 'turn' && previous.key === 'worka-setup-output' && previous.value.ready === state.ready) return previous;
    return {kind: 'turn', turn: state.turn, key: 'worka-setup-output', value: {ready: state.ready}};
  },
};
export function registerSetupOutput(ctx: Context) { return ctx.uiConversation.events.register(outputDefinition); }

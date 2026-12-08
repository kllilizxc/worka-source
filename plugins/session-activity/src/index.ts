import type {Context} from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-api-session-controller';
import type {WorkaExtensionHost} from '@realiz3r/worka/host';
import {sessionActivityResource} from './resource';
import {sessionRepliesResource} from './replies';
import {liveSessionActivity} from './live';
import {syncTurn} from '../../todo-session-start/src/sync';

export const name = 'worka-session-activity';
export const inject = ['worka', 'sessionController', 'agents'];
export async function apply(ctx: Context) {
  const host = (ctx as Context & {worka: WorkaExtensionHost}).worka;
  const turns = new Map<string, number>();
  const syncing = new Set<Promise<void>>();
  const dispose = await host.register('session-activity', {
    resources: {page: sessionActivityResource(host), live: liveSessionActivity(host, id => ctx.agents.get(id as never)?.status === 'running', (ids, changed) => {
      const selected = new Set(ids);
      const status = ctx.on('agent/status', ({agent}) => { if (selected.has(agent.id)) changed(agent.id); }, {global:true});
      const events = ctx.on('session/event', (session, event) => {
        if (selected.has(session.id) && (event.type === 'turn/start' || event.type === 'turn/end')) changed(session.id);
      }, {global:true});
      return () => { status(); events(); };
    }), replies: sessionRepliesResource(host, ctx.sessionController, (ids, invalidate) => {
      const selected = new Set(ids);
      return ctx.on('session/event', (session, event) => {
        if (selected.has(session.id) && event.type === 'assistant/message') invalidate();
      }, {global: true});
    })},
    quiescence: {
      pause() {},
      inspect: async () => ({idle: turns.size === 0 && syncing.size === 0, nextWakeAt: null}),
      resume() {},
    },
    invoke: async () => { throw new Error('Session activity is read-only'); },
    close: async () => {},
  });
  const off = ctx.on('session/event', (session, event) => {
    if (event.type === 'turn/end') { turns.delete(session.id); return; }
    if (event.type !== 'turn/start') return;
    turns.set(session.id, event.data.turn);
    const work = syncTurn(host, session.id, () => turns.get(session.id) === event.data.turn)
      .catch(error => ctx.logger.warn(`Todo session start: ${String(error)}`))
      .finally(() => { syncing.delete(work); });
    syncing.add(work);
  }, {global: true});
  ctx.effect(() => async () => { off(); turns.clear(); await Promise.allSettled([...syncing]); await dispose(); }, 'session activity');
}

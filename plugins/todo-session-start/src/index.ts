import type {Context} from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-agent';
import type {} from '@deepseek-ai/dsh-session';
import type {WorkaExtensionHost} from '@realiz3r/worka/host';
import {syncTurn} from './sync';

export const name = 'worka-todo-session-start';
export const inject = ['worka', 'agents'];
export async function apply(ctx: Context) {
  const host = (ctx as Context & {worka: WorkaExtensionHost}).worka;
  const load = async (input: any, context: any) => {
    if (!Array.isArray(input?.sessionIds) || input.sessionIds.length > 100 || input.sessionIds.some((id: unknown)=>typeof id !== 'string' || !id)) throw Error('Invalid session IDs');
    const owner = await context.note();
    if (!owner) throw Error('Session activity requires a note');
    const desktopId = (await host.app.note(owner.id)).value.desktopId;
    return Promise.all([...new Set<string>(input.sessionIds)].map(async id=>{
      const session = (await host.app.core.getSession(id))?.value;
      if (!desktopId || session?.desktopId !== desktopId) return {id,status:'unavailable'};
      const agent = ctx.agents.get(id as never);
      return {id,status:agent?.status === 'running' ? 'running' : 'idle'};
    }));
  };
  const subscribe = (input: any, invalidate: () => void) => {
    const ids = new Set(input.sessionIds);
    const a = ctx.on('agent/status', ({agent})=>{if(ids.has(agent.id))invalidate();},{global:true});
    const b = ctx.on('session/event', (session,event)=>{if(ids.has(session.id) && (event.type==='turn/start' || event.type==='turn/end'))invalidate();},{global:true});
    return ()=>{a();b();};
  };
  const turns = new Map<string, number>();
  const syncing = new Set<Promise<void>>();
  const dispose = await host.register('todo-session-start', {
    resources:{activity:{version:'1',access:'owner',load,subscribe,query:{load,subscribe}}},
    quiescence: {
      pause() {},
      inspect: async () => ({idle: turns.size === 0 && syncing.size === 0, nextWakeAt: null}),
      resume() {},
    },
    invoke:async()=>{throw Error('No direct operations');},
    close:async()=>{},
  });
  const off = ctx.on('session/event', (session,event) => {
    if (event.type === 'turn/end') { turns.delete(session.id); return; }
    if (event.type !== 'turn/start') return;
    turns.set(session.id,event.data.turn);
    const work = syncTurn(host,session.id,()=>turns.get(session.id)===event.data.turn)
      .catch(error=>ctx.logger.warn(`Todo session start: ${String(error)}`))
      .finally(()=>{syncing.delete(work);});
    syncing.add(work);
  }, {global:true});
  ctx.effect(()=>async()=>{off();turns.clear();await Promise.allSettled([...syncing]);await dispose();}, 'todo session start');
}

import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type {} from '@deepseek-ai/dsh-agent-preset-registry';
import type {} from '@deepseek-ai/dsh-tools';

const reminderTools = ['schedule_create', 'schedule_list', 'schedule_update', 'schedule_delete'] as const;

/** Keep native reminders out of Worka sessions, where they are not visible in Schedules. */
export function restrictNativeReminders(ctx: Context): () => void {
  const restrictions = new Map<Agent, () => void>();
  let refreshing = false;
  const restrict = (agent: Agent) => {
    restrictions.get(agent)?.();
    restrictions.delete(agent);
    const deny = reminderTools.filter(name => ctx.tools.get(name, agent));
    if (deny.length) restrictions.set(agent, agent.ctx.tools.restrict({ deny }));
  };
  const offCreated = ctx.on('agent/created', ({ agent }) => {
    if (!refreshing) { refreshing = true; try { restrict(agent); } finally { refreshing = false; } }
    return undefined;
  });
  const offDisposed = ctx.on('agent/disposed', ({ agent }) => {
    restrictions.get(agent)?.();
    restrictions.delete(agent);
  });
  const refresh = () => {
    if (refreshing) return;
    refreshing = true;
    try { for (const agent of ctx.agents.list()) restrict(agent); } finally { refreshing = false; }
  };
  const offToolsChanged = ctx.on('tools/change', refresh);
  const offSelected = ctx.on('agent-preset/selected', sessionId => {
    const agent = ctx.agents.get(sessionId);
    if (agent) refresh();
  });
  refresh();
  return () => {
    offCreated(); offDisposed(); offSelected(); offToolsChanged();
    for (const dispose of restrictions.values()) dispose();
    restrictions.clear();
  };
}

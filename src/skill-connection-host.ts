import { CONNECTION_AGENT_GRANT, sameAgentGrant, type AgentGrant } from './agent-grants';
import type { CoreStore } from './core/store';
import type { SessionRef } from './core/types';
import type { SkillConnectionHost } from './skill-connection-coordinator';

export interface SkillConnectionSessionCapabilities {
  busy: SkillConnectionHost['busy'];
  held?: SkillConnectionHost['held'];
  needsModelRotation?: SkillConnectionHost['needsModelRotation'];
  recover?: SkillConnectionHost['recover'];
  onIdle?: SkillConnectionHost['onIdle'];
  prepare(input: { connectionId: string; sessionId: string; desktopId?: string; cwd: string; title?: string; forDelivery?: boolean }): Promise<{ sessionId: string }>;
  getSession: CoreStore['getSession'];
  updateSession(sessionId: string, patch: Partial<SessionRef>): Promise<unknown>;
  restoreSession(sessionId: string): Promise<void>;
  archiveSession(sessionId: string): Promise<void>;
  receipt: SkillConnectionHost['receipt'];
  admit: SkillConnectionHost['admit'];
  waitForTurn?: SkillConnectionHost['waitForTurn'];
  turnActed?: SkillConnectionHost['turnActed'];
  connectionGrant?(connectionId: string): Promise<AgentGrant>;
}

export function skillConnectionHost(host: SkillConnectionSessionCapabilities): SkillConnectionHost {
  return {
    busy: id => host.busy(id),
    held: host.held,
    needsModelRotation: host.needsModelRotation,
    onIdle: host.onIdle,
    recover: host.recover,
    waitForTurn: host.waitForTurn,
    turnActed: host.turnActed,
    prepare: async input => {
      const prepared = await host.prepare(input);
      const session = await host.getSession(prepared.sessionId);
      if (!session || session.value.skillConnectionId && session.value.skillConnectionId !== input.connectionId) throw new Error('会话已属于另一条连线');
      const grant = await host.connectionGrant?.(input.connectionId) ?? CONNECTION_AGENT_GRANT;
      const upgradeGrant = !await host.busy(prepared.sessionId) && session.value.agentGrant
        && !sameAgentGrant(session.value.agentGrant, grant)
        ? { agentGrant: grant } : {};
      const initialTitle = !session.value.title && input.title?.trim() ? { title: input.title.trim() } : {};
      await host.updateSession(prepared.sessionId, {
        skillConnectionId: input.connectionId,
        agentObject: { kind: 'connection', id: input.connectionId },
        contextMode: 'task',
        ...initialTitle,
        ...upgradeGrant,
      });
      if (!input.forDelivery) await host.restoreSession(prepared.sessionId);
      return { sessionId: prepared.sessionId };
    },
    archive: sessionId => host.archiveSession(sessionId),
    restore: sessionId => host.restoreSession(sessionId),
    receipt: (sessionId, requestId) => host.receipt(sessionId, requestId),
    admit: async (sessionId, requestId, content, origin, title, workOrigin) => {
      const nextTitle = title?.trim();
      if (nextTitle) {
        const session = await host.getSession(sessionId);
        if (session && session.value.nativeTitleSource !== 'user' && (!session.value.title || !session.value.hasMessages)) {
          await host.updateSession(sessionId, { title: nextTitle });
        }
      }
      return host.admit(sessionId, requestId, content, origin, nextTitle, workOrigin);
    },
  };
}

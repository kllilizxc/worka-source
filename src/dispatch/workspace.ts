import { agentGrantDescription } from '../agent-grants';
import { sessionAgentGrants } from '../agent-runtime';
import { OBJECT_TREE_GUIDE } from '../object-read-tree';
import { methodUsageForCaller } from '../method-usage';
import { connectionSession } from './connection-scope';
import { CONNECTION_AUTHORING_GUIDANCE } from '../skill-connection-guidance';
import { NOTE_UI_GUIDE, NOTE_COMPONENTS_GUIDE, NOTE_AUTHORING_CONTRACT } from '../agent-policy';
import { FileMemory, MEMORY_GUIDE_PATH } from '../file-memory';
import { collectMemoryMessageEvidence } from '../memory-compact';
import { resolve } from 'node:path';
import { bounds, isObject, optionalText, text } from '../service-helpers';
import type { DispatchHandlers } from './types';
import { libraryCandidates } from '../library-discovery';
import { acknowledgeMobileGestureHint } from '../mobile-gesture-hint-settings';



export const workspaceHandlers = {
  'workbench.discover': async ({ service, input, caller }) => {
    const result = await service.discover(input, caller);
    // A query also searches what is not on the desk yet: library templates and the market.
    const query = optionalText(input.query)?.trim();
    if (!query || (typeof input.offset === 'number' && input.offset > 0)) return result;
    const desktopId = await service.desktops.resolve(undefined, caller).catch(() => undefined);
    if (!desktopId) return result;
    const library = await libraryCandidates(service, desktopId, query);
    return { ...result, library: library.candidates,
      scope: `${result.scope} library 是便笺库模板和市场里还没加到桌面上的便笺，每项 add 是添加方法${library.marketUnavailable ? '；市场暂时读不到' : ''}。` };
  },
  'memory.read': ({ service, input }) => (service.daydream?.memory ?? new FileMemory(service.dataRoot)).readDocument(optionalText(input.path)),
  'memory.write': async ({ service, input, caller }) => {
    const memory = service.daydream?.memory ?? new FileMemory(service.dataRoot);
    const items = input.writes ?? [{
      path: text(input.path, 'path'),
      ...(input.content !== undefined ? { content: input.content } : {}),
      ...(input.edits !== undefined ? { edits: input.edits } : {}),
      ...(input.delete !== undefined ? { delete: input.delete } : {}),
      ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
      ...(input.messageId !== undefined ? { messageId: input.messageId } : {}),
    }];
    return memory.writeDocuments(items, {
      caller: caller.kind === 'user' ? { kind: 'user' } : { kind: 'agent', sessionId: caller.sessionId },
      resolveSessionEvidence: async (targetSessionId, explicitMessageIds) => {
        if (caller.kind === 'agent' && targetSessionId !== caller.sessionId) {
          await service.dispatch('session.get', { sessionId: targetSessionId, view: 'conversation', limit: 1 }, caller);
        }
        const recent = typeof service.native?.recentMessages === 'function'
          ? await service.native.recentMessages(targetSessionId, 20).catch(() => [])
          : typeof service.native?.historyPage === 'function'
            ? (await service.native.historyPage(targetSessionId, { direction: 'backward', limit: 20 }).catch(() => ({ messages: [] }))).messages
            : [];
        const messages = [...recent];
        let defaultHumanMessageId: string | undefined;
        let seenTurnInput = false;
        for (let i = recent.length - 1; i >= 0; i--) {
          const msg = recent[i]!;
          if (msg.role === 'assistant' || msg.role === 'tool') {
            if (seenTurnInput) break;
            continue;
          }
          seenTurnInput = true;
          if (msg.role === 'user') {
            defaultHumanMessageId = msg.id;
            break;
          }
        }
        if (typeof service.native?.historyPage === 'function') {
          for (const mid of explicitMessageIds) {
            if (messages.some(message => message.id === mid)) continue;
            const page = await service.native.historyPage(targetSessionId, { fromMessageId: mid, toMessageId: mid, limit: 1 }).catch(() => undefined);
            messages.push(...page?.messages ?? []);
          }
        }
        return { ...collectMemoryMessageEvidence(messages), defaultHumanMessageId };
      },
    });
  },
  'workbench.help': async request => {
    const { service, input, caller } = request;
    const grants = caller.kind === 'agent' ? await sessionAgentGrants(service.core, caller.sessionId) : [];
    const session = caller.kind === 'agent' ? await connectionSession(request) : undefined;
    const allMethods = methodUsageForCaller(caller.kind, grants, session?.skillConnectionId);
    const methods = typeof input.method === 'string'
      ? Object.fromEntries(Object.entries(allMethods).filter(([k]) => k === input.method))
      : allMethods;
    const authorization = grants.map(agentGrantDescription);
    if (session?.skillConnectionId) return {
      relationId: session.skillConnectionId,
      methods, authorization,
      collaboration: CONNECTION_AUTHORING_GUIDANCE,
    };
    const environment = await service.updates.environment();
    return { methods, authorization, environment, files: OBJECT_TREE_GUIDE, guides: { authoring: service.guidancePath('playbooks/authoring.md'), authoringContract: NOTE_AUTHORING_CONTRACT, installation: resolve(environment.worka.directory, 'skills/workbench/repository-install.md'), ui: NOTE_UI_GUIDE, components: NOTE_COMPONENTS_GUIDE, memory: MEMORY_GUIDE_PATH }, extensions: service.extensions.names(), collaboration: CONNECTION_AUTHORING_GUIDANCE };
  },
  'canvas.layout.batch': async ({ service, input, caller }) => {
    if (caller.kind !== 'user') throw new Error('批量布局操作需要用户入口');
    if (!Array.isArray(input.items) || !input.items.length || input.items.length > 1000) throw new Error('布局批次需要 1–1000 项');
    const results: Array<{ accepted: true } | { accepted: false; error: string }> = [];
    for (const item of input.items) {
      try {
        if (!isObject(item) || !isObject(item.input)) throw new Error('无效布局项');
        const method = item.kind === 'note' ? 'note.updateLayout' : item.kind === 'group' ? 'canvas.group.update' : item.kind === 'session' ? 'session.presentation' : undefined;
        if (!method) throw new Error('未知布局类型');
        await service.dispatch(method, item.input, caller);
        results.push({ accepted: true });
      } catch (error) {
        results.push({ accepted: false, error: error instanceof Error ? error.message : String(error) });
      }
    }
    return { results };
  },
  'canvas.group.create': async ({ service, input, caller }) => { const row = await service.core.createGroup({ desktopId: await service.desktops.resolve(optionalText(input.desktopId), caller), ...(optionalText(input.id) ? { id: optionalText(input.id) } : {}), name: text(input.name, 'name'), bounds: bounds(input) }); return { id: row.key, name: row.value.name, ...row.value.bounds }; },
  'canvas.group.update': async ({ service, input }) => {
    const patch = Object.fromEntries((['x', 'y', 'width', 'height'] as const).filter(key => input[key] !== undefined).map(key => [key, input[key]]));
    await service.core.updateGroup(text(input.id, 'id'), { ...(optionalText(input.name) === undefined ? {} : { name: optionalText(input.name) }), bounds: patch });
    return { accepted: true };
  },
  'canvas.group.delete': async ({ service, input }) => { await service.core.deleteGroup(text(input.groupId, 'groupId')); return { accepted: true }; },
  'mobileGestureHint.acknowledge': ({ service }) => acknowledgeMobileGestureHint(service.core),
} satisfies DispatchHandlers;

import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { writeFileAtomic } from '../atomic-file';
import { CONNECTION_SCRIPT } from '../skill-connection-script';
import { readableRelation } from './connection-scope';
import { requireSameDesktop } from '../note-control';
import { compactRelation } from '../capability-discovery';
import { requireNoteId as noteId, text } from '../service-helpers';
import type { DispatchHandlers } from './types';
import type { JsonValue } from '../core/types';
import { atPointer, type SkillNodeEvent } from '../skill-events';
import type { SkillConnectionInboxItem } from '../skill-connection-inbox';
import { HttpError } from '../http/status-error';
import { requestLanguageContext } from '../request-language-context';

const connectionId = (input: Record<string, unknown>) =>
  typeof input.id === 'string' && input.id ? input.id
    : typeof input.connectionId === 'string' && input.connectionId ? input.connectionId : undefined;

export const connectionHandlers = {
  'connection.sessionReset': request => request.service.skillCoordinator.resetSession(text(connectionId(request.input), 'id')),
  'connection.open': async request => {
    const relation = await readableRelation(request, connectionId(request.input));
    return request.service.skillCoordinator.open(relation.id);
  },
  'connection.event': async request => {
    const relation = await readableRelation(request, connectionId(request.input));
    const eventId = text(request.input.eventId, 'eventId');
    const deliveries = await request.service.core.queryRecords<SkillConnectionInboxItem>('records', {
      prefix: 'skill-inbox:', filters: [{ field: 'connectionId', value: relation.id }, { field: 'eventId', value: eventId }], limit: 1,
    });
    if (!deliveries.rows.length) throw new HttpError(403, '事件不属于这条连线');
    const event = (await request.service.core.readRecord<SkillNodeEvent>('records', `skill-event:${eventId}`))?.value;
    if (!event) throw new HttpError(404, '事件不存在');
    const path = request.input.path;
    if (path && !path.startsWith('/')) throw new Error('path 需要 JSON Pointer');
    const value = path ? atPointer(event, path) : event;
    if (value === undefined) throw new Error('事件中没有 ' + path);
    return value as JsonValue;
  },
  'connection.events': async request => {
    const relation = await readableRelation(request, connectionId(request.input));
    return request.service.skillActivity.list(relation.id, request.input.limit);
  },
  'connection.deliveryRead': async request => {
    const relation = await readableRelation(request, connectionId(request.input));
    return request.service.skillActivity.readPendingFailure(relation.id, request.input.failureKey);
  },
  'connection.failureRead': async request => {
    const relation = await readableRelation(request, connectionId(request.input));
    return request.service.skillActivity.readFailure(relation.id, request.input);
  },
  'connection.history': async request => {
    const relation = await readableRelation(request, connectionId(request.input));
    return request.service.skillActivity.history(relation.id, request.input.itemKey, request.input.limit, request.input.turnId);
  },
  'connection.get': async request => compactRelation(await readableRelation(request, connectionId(request.input))),
  'connection.create': async request => {
    if (request.caller.kind === 'agent') {
      const nodes = await Promise.all(request.input.nodeIds.map(id => request.service.core.getNote(id)));
      for (const node of nodes) if (node) await requireSameDesktop(request.service.core, request.caller, node.value.desktopId);
    }
    const languageContext = await requestLanguageContext(request.service.core, request.caller,
      request.service.native?.requestUserText?.bind(request.service.native));
    return compactRelation(await request.service.skillLifecycle.create({ ...request.input, languageContext }));
  },
  'connection.candidates': async request => {
    const relation = await readableRelation(request, connectionId(request.input));
    return request.service.skillLifecycle.candidates(relation.id);
  },
  'connection.update': async request => {
    const relation = await readableRelation(request, connectionId(request.input));
    const change = request.input.change;
    const updated = Object.keys(change).length === 1 && change.enabled !== undefined
      ? await request.service.skillCoordinator.setEnabled(relation.id, request.input.revision, change.enabled)
      : await request.service.skillLifecycle.update(relation.id, request.input.revision, change);
    return compactRelation(updated);
  },
  'connection.bindingList': async request => {
    const relation = await readableRelation(request, connectionId(request.input));
    return request.service.skillBindings.list(relation.id);
  },
  'connection.bindingLink': async request => {
    const relation = await readableRelation(request, connectionId(request.input));
    return request.service.skillBindings.link({ connectionId: relation.id, kind: request.input.kind, source: request.input.source, target: request.input.target });
  },
  'connection.script': async request => {
    if (request.caller.kind === 'agent') {
      throw new HttpError(403, '连线已统一收敛为宿主内置初筛与无状态微调用，不再由 Agent 读写 connection.ts 脚本');
    }
    const relation = await readableRelation(request, connectionId(request.input));
    const workspace = await request.service.skillSources.ensureWorkspace(relation.id);
    const scriptPath = join(workspace, CONNECTION_SCRIPT);
    if (request.input.action === 'read') {
      const stat = await lstat(scriptPath).catch(() => undefined);
      if (!stat) return { path: scriptPath, exists: false, content: null };
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('connection.ts 必须是工作目录中的普通文件');
      return { path: scriptPath, exists: true, content: await readFile(scriptPath, 'utf8') };
    }
    const content = request.input.content ?? '';
    if (Buffer.byteLength(content, 'utf8') > 128 * 1024) throw new Error('connection.ts 不能超过 128 KB');
    const existing = await lstat(scriptPath).catch(() => undefined);
    if (existing && (!existing.isFile() || existing.isSymbolicLink())) throw new Error('connection.ts 必须是工作目录中的普通文件');
    await writeFileAtomic(scriptPath, content);
    return { path: scriptPath, exists: true, content };
  },
  'connection.archive': async request => compactRelation(await request.service.skillCoordinator.archive(text(connectionId(request.input), 'id'), request.input.revision)),
  'connection.restore': async request => compactRelation(await request.service.skillCoordinator.restore(text(connectionId(request.input), 'id'), request.input.revision, request.input.enabled === true)),
  'proposal.get': ({ service, input }) => service.proposals.get({ noteId: noteId(input), delegationId: text(input.delegationId, 'delegationId'), proposalId: text(input.proposalId, 'proposalId') }, input.hash === undefined ? undefined : text(input.hash, 'hash')),
  'proposal.apply': ({ service, input, caller, signal }) => service.proposals.apply({ noteId: noteId(input), delegationId: text(input.delegationId, 'delegationId'), proposalId: text(input.proposalId, 'proposalId'), ...(input.expectedHash === undefined ? {} : {expectedHash:text(input.expectedHash,'expectedHash')}) }, { ...caller, signal }),
} satisfies DispatchHandlers;

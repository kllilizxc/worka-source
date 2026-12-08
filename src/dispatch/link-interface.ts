import { noteCallHost } from '../note-call';
import { describeNoteInterfaces, readNoteInterface } from '../note-discovery';
import type { DispatchRequest } from './types';

/** A frame supplies only its own record and link id. Targets are host-owned. */
export async function linkInterface(request: DispatchRequest<'note.linkInterface'>) {
  const { service, input, signal } = request;
  const source = (await service.core.getNote(input.noteId))?.value;
  if (!source || !source.codeVersion) throw new Error('来源便笺不可用');
  const link = (await service.noteLinks.list(source.id, input.recordId)).find(item => item.id === input.linkId);
  if (!link) throw new Error('关联已失效，请刷新后重试');
  const target = (await service.core.getNote(link.target.noteId))?.value;
  if (!target || !target.codeVersion || !source.desktopId || target.desktopId !== source.desktopId) throw new Error('关联目标已失效或不属于当前桌面');
  const discovery = { service, caller: {kind:'action' as const, noteId:source.id}, signal };
  const call = input.call;
  if (call.operation === 'describe') return describeNoteInterfaces({...discovery,input:{noteId:target.id}});
  if (call.operation === 'read') return readNoteInterface({...discovery,input:{noteId:target.id,kind:call.kind,name:call.name}});
  const engine = service.requireEngine();
  const host = noteCallHost(service.core, service.skillCalls, engine.enqueueAction ? {enqueue:engine.enqueueAction} : undefined);
  const scoped = {noteId:target.id,name:call.name,input:call.input};
  const access = {noteId:source.id,version:source.codeVersion,caller:{kind:'iframe' as const}};
  if (call.operation === 'query') return host.query(scoped,{access,signal});
  // Keep one receipt namespace even if another connection later owns this link.
  return host.call({...scoped,requestId:call.requestId},{access,receiptScope:JSON.stringify(['record-link',source.id,input.recordId,link.id])});
}

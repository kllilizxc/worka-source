import { authorizeEffect, externalRpcProposal } from '../external-actions';
import { HttpError } from '../http/status-error';
import type { DispatchContext, DispatchHandlers } from './types';
import type { AccessContext } from '../runtime/types';

async function fileAccess({ service, caller }: DispatchContext, noteId: string, write = false): Promise<{ access: AccessContext }> {
  if (caller.kind === 'user' && caller.noteId && caller.noteId !== noteId) throw new HttpError(403, 'Managed file access belongs to another note');
  if (write && (caller.dryRun || caller.replay || service.replay)) throw new HttpError(403, 'Managed file writes are unavailable in replay or trial runs');
  const note = await service.core.getNote(noteId);
  if (!note) throw new HttpError(404, 'Note is unavailable');
  return { access: { noteId, version: note.value.codeVersion ?? 'unknown', caller: { kind: caller.kind === 'action' ? 'agent' : caller.kind, sessionId: caller.sessionId } } };
}
/** The frame supplies its host-bound noteId; worker callers use their separate bound RPC. */
export const fileHandlers = {
  'note.files.put': async request => request.service.noteFiles.put(request.input.input, await fileAccess(request, request.input.noteId, true)),
  'note.files.info': async request => request.service.noteFiles.info(request.input.ref, await fileAccess(request, request.input.noteId)),
  'note.files.read': async request => request.service.noteFiles.read(request.input.ref, await fileAccess(request, request.input.noteId)),
  'note.files.remove': async request => { await authorizeEffect(request.service.core, request.input.noteId, request.caller, {proposal:externalRpcProposal(request.input.noteId,'note.files.remove',request.input,'删除附件')}); return request.service.noteFiles.remove(request.input.ref, await fileAccess(request, request.input.noteId, true)); },
} satisfies DispatchHandlers;

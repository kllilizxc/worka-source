import { text, optionalText } from '../service-helpers';
import type { DispatchHandlers } from './types';
import type { Caller } from '../application/contracts';
function user(caller: Caller) { if (caller.kind !== 'user') throw new Error('此更新操作需要用户入口'); }
export const updateHandlers = {
  'updates.reloadPlugin': ({ service, input, caller, signal }) => service.updates.reloadPlugin({ packageName: text(input.packageName, 'packageName'), directory: optionalText(input.directory), source: optionalText(input.source), origin: input.origin }, caller, signal),
  'updates.pause': ({ service, input, caller }) => { user(caller); return service.updates.pause(text(input.roundId, 'roundId')); },
  'hostUpdates.get': ({ service, caller }) => { user(caller); return service.updates.host.view(); },
  'hostUpdates.check': ({ service, caller }) => { user(caller); return service.updates.host.check(); },
  'updates.get': ({ service }) => service.updates.view(),
  'updates.configure': ({ service, input, caller }) => { user(caller); return service.updates.configure(input.config); },
  'updates.check': ({ service, input, caller }) => { user(caller); return service.updates.check(input.autoApply ? { autoApply: true } : undefined); },
  'updates.decidePermissions': ({ service, input, caller }) => { user(caller); return service.updates.decidePermissions(text(input.itemId, 'itemId'), text(input.hash, 'hash'), Boolean(input.approve), optionalText(input.roundId)); },
  'updates.enqueue': ({ service, input, caller }) => {
    user(caller);
    if (!Array.isArray(input.ids) || !input.ids.every(id => typeof id === 'string')) throw new Error('ids 必须为字符串数组');
    return service.updates.enqueue(input.ids, typeof input.desktopId === 'string' ? input.desktopId : undefined);
  },
  'updates.activate': ({ service, input, caller, signal }) => service.updates.activate(optionalText(input.roundId), text(input.itemId, 'itemId'), signal, caller),
  'updates.validate': ({ service, input, caller, signal }) => service.updates.validate(optionalText(input.roundId), text(input.itemId, 'itemId'), caller, signal),
  'updates.candidate.read': ({ service, input, caller }) => service.updates.readCandidateFile(optionalText(input.roundId), text(input.itemId, 'itemId'), text(input.path, 'path'), caller),
  'updates.candidate.write': ({ service, input, caller }) => service.updates.writeCandidateFile(optionalText(input.roundId), text(input.itemId, 'itemId'), text(input.path, 'path'), text(input.sha256, 'sha256'), String(input.content), caller),
  'updates.removePlugin': ({ service, input, caller, signal }) => service.updates.removePlugin(text(input.packageName, 'packageName'), caller, signal),
  'updates.rollbackPlugin': ({ service, input, caller, signal }) => service.updates.rollbackPlugin(text(input.packageName, 'packageName'), caller, signal),
} satisfies DispatchHandlers;

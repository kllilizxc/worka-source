import { optionalText, text } from '../service-helpers';
import type { DispatchHandlers } from './types';

export const previewHandlers = {
  'preview.start': async ({ service, input, caller }) => { if (!service.previews) throw new Error('预览服务未就绪'); return (await service.previews.start({ ...input, noteId: optionalText(input.noteId) ?? caller.noteId })).value; },
  'preview.get': async ({ service, input }) => (await service.previews?.get(text(input.key, 'key')))?.value,
  'preview.list': async ({ service }) => (await service.previews?.list())?.map(row => row.value) ?? [],
  'preview.stop': async ({ service, input }) => (await service.previews?.stop(text(input.key, 'key')))?.value,
} satisfies DispatchHandlers;

import type { DispatchHandlers } from './types';
const owner = (input: { desktopId: string; sessionId: string }) => ({ desktopId: input.desktopId, sessionId: input.sessionId });

export const conversationReferenceHandlers = {
  'conversation.reference.cancelUnadmitted': ({ service, input }) => service.referenceSubmissions.cancelUnadmitted(owner(input), input.requestId),
  'conversation.reference.status': ({ service, input }) => service.referenceSubmissions.status(owner(input), input.requestId),
  'conversation.reference.submit': ({ service, input }) => service.referenceSubmissions.submit({
    locale: input.locale, owner: owner(input), requestId: input.requestId, text: input.text, references: input.references, delivery: input.delivery,
  }),
  'conversation.reference.add': ({ service, input, caller }) => service.conversationReferences.add(
    owner(input),
    { referenceId: input.referenceId, body: input.body, context: input.context,
      ...(input.screenshot ? { screenshot: input.screenshot } : {}),
      source: { id: caller.device ? `local:${caller.device}` : 'local', label: '我的批注' } },
  ),
  'conversation.reference.list': ({ service, input }) => service.conversationReferences.list(owner(input)),
  'conversation.reference.replies': ({ service, input }) => service.conversationReferences.replyQuotes(owner(input)),
  'conversation.reference.recordReply': ({ service, input }) => service.conversationReferences.recordReplyPreview(owner(input), input.requestId, input.preview),
  'annotation.list': ({ service, input }) => service.recordMessages.listAnnotations(input.desktopId),
  'conversation.reference.edit': ({ service, input }) => service.conversationReferences.edit(owner(input), input.referenceId, input.revision, input.body),
  'conversation.reference.remove': async ({ service, input }) => {
    await service.conversationReferences.remove(owner(input), input.referenceId);
    return { accepted: true };
  },
} satisfies DispatchHandlers;

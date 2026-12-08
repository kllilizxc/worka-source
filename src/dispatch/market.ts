import type { DispatchHandlers } from './types';
export const marketHandlers = {
  'market.publishTargets': ({service,input}) => service.marketPublisher.targets(input.desktopId),
  'market.publishPreview': ({service,input}) => service.marketPublisher.preview(input.id),
  'market.publishFile': ({service,input}) => service.marketPublisher.file(input.id,input.path),
  'market.publishPrepare': ({service,input}) => {
    if (service.replay) throw new Error('Market publishing is disabled during replay');
    return service.marketPublisher.prepare({...input, description:input.description ?? ''});
  },
  'market.contributeInspect': ({service,input}) => {
    if (service.replay) throw new Error('Market publishing is disabled during replay');
    return service.marketPublisher.inspectContribution(input);
  },
  'market.contributePrepare': ({service,input}) => {
    if (service.replay) throw new Error('Market publishing is disabled during replay');
    return service.marketPublisher.prepareContribution(input);
  },
  'market.publishSubmit': ({service,input}) => {
    if (service.replay) throw new Error('Market publishing is disabled during replay');
    return service.marketPublisher.submit(input.id,input.replaceCommit);
  },
  'market.publishStatus': ({service,input}) => service.marketPublisher.status(input.id),
  'market.submitListing': ({service,input}) => {
    if (service.replay) throw new Error('Market publishing is disabled during replay');
    return service.marketPublisher.submitListing(input);
  },
  'market.publishMembers': ({service,input,signal}) => service.desktopTemplates.publicationMembers(input.desktopId,signal),
  'market.list': ({ service, input }) => service.market.list(input.refresh),
  'market.inspectLink': ({ service, input, signal }) => service.market.inspectLink(input.source, signal, input.path),
  'market.previewDesktop': ({ service, input, signal }) => service.market.previewDesktop(input.source, signal, input.path),
  'note.importPreview': ({ service, input, signal }) => service.market.preview(input.source, signal, input.previewId, input.path),
  'note.import': ({ service, input, caller, signal }) => {
    if (service.replay) throw new Error('Market installs are disabled during replay');
    return service.market.install(input, caller, signal);
  },
  'note.importStatus': ({ service, input }) => service.market.status(input.requestId, input.desktopId),
} satisfies DispatchHandlers;

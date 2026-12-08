import type { DispatchHandlers } from './types';
export const objectAgentHandlers = {
  'trigger.authorize': ({ service, input, caller }) => service.agentTriggers.authorize(input.id, input.expectedRevision, input.limits, caller),
  'trigger.update': ({ service, input }) => service.agentTriggers.update(input.id, input.expectedRevision, input.settings),
  'object.get': ({ service, input }) => service.objects.get(input.object),
  'object.update': ({ service, input }) => service.objects.update(input.object, input.expectedRevision, input.change),
  'agent.get': ({ service, input }) => service.objectAgents.get(input.object),
  'agent.attach': ({ service, input, caller }) => service.objectAgents.attach(input.object, {
    goal: input.goal, contextFiles: input.contextFiles, grant: input.grant, ...(input.model ? { model: input.model } : {}), ...(input.modelFallbacks ? { modelFallbacks: input.modelFallbacks } : {}), ...(input.schedule ? { schedule: input.schedule } : {}),
  }, input.expectedRevision, caller),
  'agent.run': ({ service, input, caller }) => service.objectAgents.run(input.object, input, caller),
} satisfies DispatchHandlers;

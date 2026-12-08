import { readHomeSettings, updateHomeSettings } from '../home-settings';
import { NextStepClaimRejected } from '../suggestions';
import type { DispatchHandlers } from './types';
import type { ReferenceSubmission } from '../conversation-reference-contract';
import { HomeTodos } from '../home-todo';
import { attentionRuns } from '../home-attention-observations';
import { completeHomeWelcome, readHomeWelcome } from '../home-welcome';

export const homeHandlers = {
  'home.settings.get': ({ service }) => readHomeSettings(service.core),
  'home.settings.update': ({ service, input }) => updateHomeSettings(service.core, input.enabled, input.baseRevision),
  'home.welcome.get': ({ service }) => readHomeWelcome(service),
  'home.welcome.complete': ({ service, input }) => completeHomeWelcome(service, input),
  'home.presence': async ({service,input,caller}) => {
    if (!service.attention) throw Error('Home attention unavailable');
    await service.attention.presence(input.desktopId,input.sessionId,input.visible,`${caller.device ?? 'local'}:${input.view}`);
    return {accepted:true as const};
  },
  'session.presence': async ({service,input,caller}) => {
    service.attention?.sessionPresence(input.desktopId,input.sessionId,input.visible,`${caller.device ?? 'local'}:${input.view}`);
    return {accepted:true as const};
  },
  'home.attention.executions': async ({service}) => {
    await service.attention?.tick();
    return attentionRuns(service.core);
  },
  'home.todo.list': ({service,input}) => new HomeTodos(service.core).list(input.desktopId),
  'suggestion.shown': ({ service, input }) => service.suggestions.markShown(input),
  'suggestion.dismiss': ({ service, input }) => service.suggestions.dismissNext(input),
  'suggestion.send': async ({ service, input, caller }) => {
    if (caller.kind !== 'user') throw new Error('推荐消息需要用户发送');
    const owner = { desktopId: input.desktopId, sessionId: input.sessionId };
    const failed = (message = '这条下一步没有发送，请检查当前会话和材料后重试') => ({ message, requestId: input.requestId, owner, references: [], createdAt: Date.now(), state: 'failed' as const });
    if (input.delivery.attachments.length || input.delivery.mode !== 'queue') return failed('下一步只能从没有附件和引用的空输入框发送');
    try {
      await service.suggestions.claimNext(owner, input.candidate, input.requestId, input.text, input.allowEdited === true);
    } catch (error) {
      // A store failure cannot prove an earlier native attempt did not run. Existing recovery owns uncertainty.
      return { ...failed(error instanceof Error ? error.message : '这条下一步尚未核对'), state: error instanceof NextStepClaimRejected ? 'failed' as const : 'unknown' as const };
    }
    let receipt: ReferenceSubmission;
    try {
      receipt = await service.referenceSubmissions.submit({ owner, requestId: input.requestId, text: input.text, locale: input.locale, references: [], delivery: { mode: 'queue', attachments: [] } });
    } catch {
      // Preflight can fail before a journal exists. Seal only unadmitted requests, never replay native work.
      const status = await service.referenceSubmissions.status(owner, input.requestId).catch(() => ({ state: 'unknown' as const }));
      if (status.state === 'missing') {
        const cancelled = await service.referenceSubmissions.cancelUnadmitted(owner, input.requestId).catch(() => ({ state: 'unknown' as const }));
        receipt = { ...failed(), owner, requestId: input.requestId, references: [], createdAt: Date.now(), state: cancelled.state };
      } else receipt = { ...failed(), owner, requestId: input.requestId, references: [], createdAt: Date.now(), state: status.state };
    }
    return receipt;
  },
} satisfies DispatchHandlers;

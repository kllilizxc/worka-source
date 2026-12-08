import { createHash } from 'node:crypto';
import type { Caller } from './application/contracts';
import type { ScheduleModel } from './core/types';
import type { DispatchServices } from './dispatch/types';
import { callerDesktop, requireSameDesktop } from './note-control';

type Services = Pick<DispatchServices, 'core' | 'skillConnections'>;

/** Communication stays on the caller's desktop and retains the exact source session. */
export async function requireCommunicationDesktop(service: Services, caller: Caller, desktopId?: string) {
  if (caller.kind !== 'agent') return;
  await requireSameDesktop(service.core, caller, desktopId);
  const source = caller.sessionId ? (await service.core.getSession(caller.sessionId))?.value : undefined;
  if (!source) throw new Error('Session is unavailable');
  return source;
}

export async function communicationSession(service: Services, caller: Caller, sessionId: string) {
  const session = (await service.core.getSession(sessionId))?.value;
  if (!session) throw new Error('找不到工作台会话');
  const desktopId = await callerDesktop(service.core, {kind:'agent',sessionId});
  await requireCommunicationDesktop(service, caller, desktopId);
  return {...session, ...(desktopId ? {desktopId} : {})};
}

/** Stored with the existing execution input, not in a second mailbox or permission store. */
export type SessionMessage = {
  sourceSessionId: string;
  /** Host marks a newly created handoff for its first-prompt title generation. */
  newSession?: true;
  sourceRequestId?: string;
  replyToRequestId?: string;
  /** Host-authored marker: this handoff originated in the desktop Home. */
  homeReplyExpected?: true;
}

/** Identical hand-offs in one source request share the existing durable receipt. */
export function connectionMessageRequestId(sourceSessionId: string, sourceRequestId: string | undefined,
  input: { sessionId?: string; noteId?: string; newSession?: boolean; title?: string; modelSelection?: ScheduleModel; contextMode?: 'direct' | 'summary' | 'empty'; content: string; delivery?: 'queue' | 'steer'; replyToRequestId?: string; record?: import('./record-resolver').RecordAddress; context?: unknown; locale?: string }) {
  if (!sourceRequestId) throw new Error('Session communication requires a stable requestId when the source request is unavailable');
  const target = input.sessionId ?? (input.newSession ? (input.noteId ? `newSession:note:${input.noteId}` : 'newSession') : input.noteId ? `note:${input.noteId}` : undefined);
  return 'session-message:' + createHash('sha256').update(JSON.stringify([
    sourceSessionId, sourceRequestId, target, input.content, input.delivery ?? 'queue',
    input.replyToRequestId ?? null, input.context ?? null, input.locale ?? null,
    ...(input.title === undefined ? [] : [input.title.trim()]),
    ...(input.modelSelection === undefined ? [] : [input.newSession ? { initialModelSelection: {
      provider: input.modelSelection.provider, model: input.modelSelection.model, reasoningEffort: input.modelSelection.reasoningEffort,
    } } : { modelSelection: {
      provider: input.modelSelection.provider, model: input.modelSelection.model, reasoningEffort: input.modelSelection.reasoningEffort,
    }, ...(input.contextMode ? { switchContextMode: input.contextMode } : {}) }]),
    ...(input.record ? [{ record: [input.record.noteId, input.record.recordId] }] : []),
  ])).digest('hex');
}

export function sessionMessageContext(message: SessionMessage, requestId: string) {
  if (message.sourceRequestId === requestId && message.replyToRequestId === requestId
    && (requestId.startsWith('home-attention-review:') || requestId.startsWith('home-briefing-review:') || requestId.startsWith('home-idle-ideas:'))) {
    return '';
  }
  return '\n\n会话间消息（来源由宿主标记）：' + JSON.stringify({ ...message, requestId })
    + (requestId.startsWith('home-worker-reply:')
      ? '\n这是工作会话回信。先按终态闭环验收：遇到单模型限额/超时失败、未查明根因、仅给绕路缓解（如手动脚本或加按钮掩盖原故障）、漏做原要求，或在现有授权（含测试环境操作）内换模型/换路径仍可推进的，先调工具对 sourceSessionId 换模继续（session.send 传 modelSelection）或直接打回补做完并输出 <worka:silent/>，绝不把原始报错直接转给用户；仅在真正验通闭环、转达用户尚未查看的提问结果、确需用户本人拍板选项/授权，或试尽可用路径仍卡死（说明已试动作与真实阻塞）时答复用户。无需只为确认收到回信。'
      : message.replyToRequestId
        ? '\n这是一条回信。结合原请求处理结果；无需仅为确认收到再次回信。'
        : message.homeReplyExpected
          ? '\n这是 Home 交办。沿用原事项和本会话进展。只有项目链接时自行查明事项归属，按项目已有流程交付并完成其中要求的登记。授权范围内自行解决前置问题。宿主会把本轮结果交给 Home，回报可核对的交付物或实际阻塞。需要拍板时给出选项和建议，权限审批走原生入口。'
          : '\n完成或遇到阻塞后，用 session.send 向 sourceSessionId 回信，replyToRequestId 使用本消息 requestId，另取稳定的新 requestId；说明实际结果和必要依据或失败原因。面向用户的回复不叙述验证过程，不把未确认的操作说成完成。');
}

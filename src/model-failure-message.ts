import { errorHttpStatus, isCodexRebindRequired, nativeErrorClass } from './failure-classification';
import { defineMessages, selectMessages } from '@dsh-workbench/runtime/internal';

const messages = defineMessages('zh-CN', {
  refused: '模型服务拒绝了请求（{status}）。请检查模型连接和访问权限。',
  unavailable: '模型服务暂时不可用。请稍后重试。',
  malformedResponse: '模型返回内容不完整或格式异常，请重试或更换模型。',
  requestFailed: '本轮请求未能完成，请重试或更换模型。',
  timeout: '等待模型服务响应超时，请稍后重试。',
  retryTimeout: '自动重试时等待模型响应超时，请稍后再试。',
  rateLimit: '模型服务暂时限流，请稍后重试。',
  quota: '模型使用额度已用完，请检查额度。',
  auth: '模型服务认证失败，请检查模型连接。',
  transport: '与模型服务的连接中断，请稍后重试。',
  storageBusy: '本地存储正忙，请稍后重试。',
  relayBusy: '执行环境正忙，请稍后重试。',
  relayRouting: '当前模型通道连接失败，请检查网络代理或登录状态，或更换模型。',
  sessionRebind: '当前对话连接已失效，请在模型菜单重新选择模型以接续对话。',
  sessionExpired: '当前对话连接已失效。',
  sessionReconnect: '接续对话',
  sessionReconnectFailed: '暂时无法接续对话，请在模型菜单重新选择模型。',
  contextLength: '当前对话上下文已超过模型容量上限，请在模型菜单选择“总结继续”或新建对话。',
  invalidRequest: '请求无效，请检查模型设置。',
  failed: '失败：{message}',
  conversation: '对话', connection: '连线', note: '便笺', deletedNote: '已删除的便笺', schedule: '计划', run: '运行', preview: '预览', action: '动作', handoff: '交接', connectionCheck: '连线检查', scheduledTask: '定时任务', scheduledNamed: '定时任务「{name}」', actionNamed: '动作「{name}」',
  turn: '这轮对话',
  needsInput: '{label}需要你处理',
  failure: '{label}失败',
  ambiguous: '{label}结果尚未确认',
  completed: '{label}已完成',
  subject: '{label}：{what}',
  approval: '等待你的审批',
  answer: '需要你的回答',
  commentCheck: '批注需要核对',
  commentReply: '批注需要你回复',
  taskCompleted: '已完成', taskInput: '需要输入', taskFailed: '执行失败', taskAttention: '需要处理',
  deliveryUnconfirmed: '消息投递结果未确认，请核对原请求。', deliveryFailed: '消息没有送出，请稍后重试。',
  recoveryUnconfirmed: '恢复结果尚未确认，请核对原请求。', resultUnconfirmed: '没有拿到这轮的结果，请核对原对话。',
}, { en: {
  refused: 'The model service refused the request ({status}). Check your model connection and access permissions.',
  unavailable: 'The model service is unavailable. Try again later.',
  malformedResponse: 'The model returned an incomplete or invalid response. Retry or choose another model.',
  requestFailed: 'This request could not be completed. Retry or choose another model.',
  timeout: 'The model service took too long to respond. Try again later.',
  retryTimeout: 'The model request timed out during automatic retry. Try again later.',
  rateLimit: 'The model service is rate limiting requests. Try again later.',
  quota: 'The model quota has been exhausted. Check the available quota.',
  auth: 'Model service authentication failed. Check the model connection.',
  transport: 'The connection to the model service was interrupted. Try again later.',
  storageBusy: 'Local storage is busy. Try again shortly.',
  relayBusy: 'The execution environment is still busy. Try again shortly.',
  relayRouting: 'The model runtime could not reach its workspace service. Check your network proxy or sign-in status, or choose another model.',
  sessionRebind: 'This conversation’s runtime session expired. Reselect a model in the model menu to continue.',
  sessionExpired: 'This conversation’s runtime session expired.',
  sessionReconnect: 'Continue conversation',
  sessionReconnectFailed: 'Could not continue this conversation. Reselect a model in the model menu.',
  contextLength: 'This conversation exceeds the model’s context limit. Choose “Summarize and continue” in the model menu or start a new conversation.',
  invalidRequest: 'The request is invalid. Check the model settings.',
  failed: 'Failed: {message}',
  conversation: 'Conversation', connection: 'Connection', note: 'Note', deletedNote: 'Deleted note', schedule: 'Schedule', run: 'Run', preview: 'Preview', action: 'Action', handoff: 'Handoff', connectionCheck: 'Connection check', scheduledTask: 'Scheduled task', scheduledNamed: 'Scheduled task “{name}”', actionNamed: 'Action “{name}”',
  turn: 'This turn',
  needsInput: '{label} needs your attention',
  failure: '{label} failed',
  ambiguous: '{label} has an unconfirmed result',
  completed: '{label} completed',
  subject: '{label}: {what}',
  approval: 'Waiting for your approval',
  answer: 'Your answer is needed',
  commentCheck: 'Comment needs review',
  commentReply: 'Comment needs your reply',
  taskCompleted: 'Completed', taskInput: 'Needs input', taskFailed: 'Failed', taskAttention: 'Needs attention',
  deliveryUnconfirmed: 'Message delivery is unconfirmed. Check the original request.', deliveryFailed: 'The message was not sent. Try again later.',
  recoveryUnconfirmed: 'Recovery is unconfirmed. Check the original request.', resultUnconfirmed: 'The turn result is unavailable. Check the original conversation.',
} });

export const failureCopy = (locale: string) => selectMessages(messages, locale);
export function formatFailureCopy(template: string, values: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/g, (_, key: string) => String(values[key] ?? ''));
}

export function isSessionRebindFailure(error: { code?: unknown; message?: unknown }): boolean {
  return error.code === 'CODEX_THREAD_RESUME_FAILED' || isCodexRebindRequired(error.code, error.message);
}

/** Only a bounded HTTP status or known host classification may cross the provider-error display boundary. */
export function modelFailureMessage(error: unknown, locale: string): string {
  const record = error as { message?: unknown; code?: unknown } | undefined;
  const code = record?.code;
  const status = errorHttpStatus(error);
  const errorClass = nativeErrorClass(code, status, record?.message ?? error);
  const copy = failureCopy(locale);
  if (errorClass === 'storage-busy') return copy.storageBusy;
  if (code === 'CODEX_THREAD_ACTIVE_WRITER' || errorClass === 'relay-busy') return copy.relayBusy;
  if (isSessionRebindFailure({ code, message: record?.message ?? error })) return copy.sessionRebind;
  if (errorClass === 'relay-routing') return copy.relayRouting;
  if (errorClass === 'context-length') return copy.contextLength;
  if (errorClass === 'invalid-request') return copy.invalidRequest;
  if (errorClass === 'auth') return copy.auth;
  if (errorClass === 'forbidden') return formatFailureCopy(copy.refused, { status: 403 });
  if (code === 'MODEL_RETRY_TIMEOUT') return copy.retryTimeout;
  if (errorClass === 'timeout') return copy.timeout;
  if (code === 'ACCOUNT_QUOTA') return copy.quota;
  if (status === 429 || errorClass === 'rate-limit') return copy.rateLimit;
  if (errorClass === 'quota') return copy.quota;
  if (errorClass === 'transport') return copy.transport;
  if (code === 'MALFORMED_RESPONSE' || code === 'EMPTY_RESPONSE') return copy.malformedResponse;
  if (errorClass === 'provider-server') return copy.unavailable;
  return copy.requestFailed;
}

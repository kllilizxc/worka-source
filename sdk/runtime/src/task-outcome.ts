/** Shared read-only projection. A finished agent turn never proves a deployment. */
export interface TaskOutcomeSource {
  status: string;
  execution?: {status: string; error?: string; requestId?: string; result?: {interrupted?: boolean}};
  requirementVersion?: number;
  pendingRequestId?: string;
  resultReadAt?: number;
  archived?: boolean;
  proposal?: { status?: string };
  proposals?: Array<{ status?: string }>;
  candidate?: unknown;
  feedback?: Array<{connectionId:string;subject?:string;status:string;manual?:boolean}>;
  preview?: { status: string };
  outcome?: { status: string; summary?: string; replySuggestion?: string; recordedAt?: number; requirementVersion?: number; requestId?: string };
}
/** A result completes only its own request and requirement. */
export function currentTaskOutcome(task: TaskOutcomeSource) {
  const outcome = task.outcome;
  if (!outcome || task.pendingRequestId) return undefined;
  if (outcome.requirementVersion === undefined || outcome.requirementVersion !== task.requirementVersion) return undefined;
  if (task.execution?.requestId && outcome.requestId !== task.execution.requestId) return undefined;
  return outcome;
}
export function taskOutcome(task: TaskOutcomeSource) {
  const outcome = currentTaskOutcome(task);
  const proposal = task.proposal ?? task.proposals?.at(-1);
  const pending = proposal?.status === 'pending-approval';
  const feedback = new Map(task.feedback?.map(f=>[JSON.stringify([f.connectionId,f.subject]),f]));
  const repairBlocked = [...feedback.values()].some(f=>f.status==='failed' && f.manual);
  const unresolvedOutcome = ['blocked', 'needs-input', 'failed', 'unknown'].includes(outcome?.status ?? '');
  const delivery = repairBlocked ? '成果验证受阻' : task.preview?.status === 'failed' ? '成果交接失败'
    : pending ? '待合入'
    : task.candidate ? '候选已产出'
    : outcome?.status === 'completed' ? '结论已出' : unresolvedOutcome ? '交付受阻' : ['review', 'completed'].includes(task.status) ? '结果未记录' : '尚未交付';
  const needsAction = repairBlocked || unresolvedOutcome || ['needs-input', 'blocked', 'failed', 'unknown'].includes(task.status) || pending || task.preview?.status === 'failed';
  const unread = Boolean(outcome && outcome.recordedAt && (task.resultReadAt ?? 0) < outcome.recordedAt);
  const section = task.archived ? 'history' : needsAction ? 'attention' : unread ? 'result'
    : ['dispatching', 'running'].includes(task.status) ? 'running' : 'history';
  const next = repairBlocked ? '自动修复已停止，核对交付反馈' : task.preview?.status === 'failed' ? '核对成果交接失败原因'
    : unresolvedOutcome ? '查看结果与未解决事项，决定下一步'
    : task.status === 'needs-input' ? '补充所需信息'
    : ['blocked', 'failed', 'unknown'].includes(task.status) ? '查看阻塞原因，决定下一步'
    : pending ? '审核提案后决定是否合入'
    : task.candidate ? '打开候选查看验收范围'
    : outcome?.status === 'completed' ? '查看结论，无需操作' : ['review', 'completed'].includes(task.status) ? '查看本轮记录与剩余工作' : '正常推进，无需操作';
  return { delivery, needsAction, unread, section, next, executionStatus: task.execution?.status, executionError: task.execution?.error,
    todoStatus: needsAction || !outcome || outcome.status !== 'completed' || Boolean(task.candidate) || ['running', 'dispatching', 'paused', 'cancelled'].includes(task.status) ? 'in_progress' : 'done' } as const;
}

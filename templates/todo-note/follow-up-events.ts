import { z } from '@realiz3r/worka-runtime';
import { note, type TodoItem } from './model';
import type { WriteContext } from './state';

export const activeFollowUp = (item: TodoItem) => !!item.followUp && !item.followUp.paused && !item.archived && item.status !== 'done' && item.followUp.next.kind !== 'done';
export const followUpUserRequest = (ctx: Pick<WriteContext, 'caller'>) => ['user', 'iframe'].includes(ctx.caller.kind) || ctx.caller.userOrigin === true;
type FollowUpReason = 'claimed' | 'evidence' | 'due' | 'resume' | 'result';
export const followUpRequested = note.event({ name: 'items.followUpRequested', visibility: 'public',
  description: '已认领事项需要主责连线核对交付；按原事项当前版本、暂停状态和权限续办，事件本身不授权对外操作。',
  payload: z.object({ itemId: z.string(), title: z.string(), revision: z.string(), version: z.number(), ownerConnectionId: z.string(), reason: z.enum(['claimed', 'evidence', 'due', 'resume', 'result']) }),
  objectRef: '/itemId', objectLabel: '/title', revision: '/revision',
});
export async function wakeFollowUp(ctx: WriteContext, item: TodoItem, revision: string, reason: FollowUpReason) {
  if (!activeFollowUp(item)) return;
  const followUp = item.followUp!;
  await followUpRequested.publish(ctx, { itemId: item.id, title: item.title, revision, version: followUp.version, ownerConnectionId: followUp.ownerConnectionId, reason },
    { key: `${item.id}:${followUp.version}:${reason}`, exclusive: true });
}
/** Worker results, unlike the coordinator's own writeback, warrant another check. */
export function withFollowUpResult(ctx: WriteContext, item: TodoItem, receipt = false): TodoItem {
  if (!activeFollowUp(item) || !receipt && !item.sessions?.some(link => !link.archived && link.sessionId === ctx.caller.sessionId)) return item;
  return { ...item, followUp: { ...item.followUp!, version: item.followUp!.version + 1 } };
}

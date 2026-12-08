import { automaticNotification } from '../notification-owner';
import type {CoreStore} from '../core/store';
import type {JsonValue} from '../core/types';
import type {ExternalActionProposal} from '../external-actions';
import type {NoteInvocation} from '../runtime/triggers';

/** Publish the reviewable request as an ordinary completed run and existing notification.
 * The rejected effect is neither enqueued again nor kept as a pending operation. */
export async function publishTriggerProposal(core: CoreStore, task: NoteInvocation, proposal: ExternalActionProposal) {
  const id=`trigger-proposal:${task.id}`;
  if (!await core.getExecutionMeta(id)) {
    const now=Date.now();
    try {
      await core.saveExecution({id,kind:'action',status:'completed',noteId:task.noteId,callerKind:'action',startedAt:now,finishedAt:now,
        summary:'对外操作需要确认',result:{proposal} as unknown as JsonValue}, {expectedRevision:null});
    } catch (error) { if (!await core.getExecutionMeta(id)) throw error; }
  }
  const notice = await automaticNotification(core, {key:id,kind:'action',occurrenceId:task.id,sourceNoteId:task.noteId,sourceExecutionId:id,
    title:'对外操作需要确认',body:'请打开运行详情核对操作；确认后通过会话发起新的请求。',target:{type:'run',id},resolved:false}, {noteId:task.noteId,needsAttention:true});
  if (notice) await core.upsertNotification(notice);
  return id;
}

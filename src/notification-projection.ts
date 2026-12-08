import type { CoreStore } from './core/store';
import type { NotificationMetadata } from './core/types';
import type { TaskPort } from './domain-ports/tasks';
import { notificationView } from './view-projections';
import { readHomeSettings } from './home-settings';
import { isLiveInputNotification } from './notification-semantics';

/** One read projection, with shared source lookups and no duplicate outcome state. */
export function notificationProjector(core: Pick<CoreStore, 'getExecutionMeta' | 'readRecord'>, tasks?: Pick<TaskPort, 'progress'>, settings?: ReturnType<typeof readHomeSettings>) {
  const taskReads = new Map<string, ReturnType<TaskPort['progress']>>();
  const runs = new Map<string, ReturnType<CoreStore['getExecutionMeta']>>();
  return async (record: NotificationMetadata) => {
    const view = notificationView(record);
    // A live approval created while Home was enabled still belongs to its
    // worker. When Home is off, open the original request without rewriting its receipt.
    if (record.sourceSessionId && record.notificationSessionId
      && view.target?.type === 'conversation' && view.target.id === record.notificationSessionId
      && isLiveInputNotification(record.key, record) && !(await (settings ??= readHomeSettings(core))).enabled) {
      const target = { type: 'conversation' as const, id: record.sourceSessionId };
      view.target = view.rawTarget = target;
      view.sessionId = record.sourceSessionId;
      delete view.href;
    }
    let sourceStatus: string | undefined;
    if (record.sourceTaskId && record.sourceNoteId && tasks) {
      let read = taskReads.get(record.sourceNoteId);
      if (!read) { read = tasks.progress(record.sourceNoteId).catch(() => []); taskReads.set(record.sourceNoteId, read); }
      const task = (await read).find(task => task.id === record.sourceTaskId);
      // A newer revision is a different event; never paint an old result with it.
      if (task && `${task.sessionId}:${task.revision}` === record.occurrenceId) sourceStatus = task.status;
    } else if (record.sourceExecutionId && !record.sourceExecutionId.startsWith('notice:')) {
      let read = runs.get(record.sourceExecutionId);
      if (!read) { read = core.getExecutionMeta(record.sourceExecutionId).catch(() => undefined); runs.set(record.sourceExecutionId, read); }
      sourceStatus = (await read)?.value.status;
    }
    return { ...view, ...(sourceStatus ? { sourceStatus } : {}) };
  };
}

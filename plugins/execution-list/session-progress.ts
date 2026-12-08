import type {SessionTaskProgress} from '../../src/session-notification-policy';
import {taskSchema} from '../../templates/execution-list-note/model';
import {isObject} from '../../src/service-helpers';

/** Translate business facts only; notification copy, priority and receipts belong to the host. */
export function listProgress(value: unknown): SessionTaskProgress[] {
  if (!isObject(value) || !Array.isArray(value.tasks)) return [];
  return value.tasks.flatMap(raw => {
    const parsed = taskSchema.safeParse(raw);
    if (!parsed.success || !parsed.data.sessionId || !parsed.data.progress) return [];
    const task = parsed.data, progress = task.progress!;
    return [{id: task.id, sessionId: task.sessionId!, title: task.title, revision: String(progress.revision),
      status: progress.status === 'in-progress' ? 'running' as const : progress.status,
      summary: progress.summary, updatedAt: progress.updatedAt, read: (task.readRevision ?? 0) >= progress.revision,
      archived: isObject(raw) && raw.archived === true}];
  });
}

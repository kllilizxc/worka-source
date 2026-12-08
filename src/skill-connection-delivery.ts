import type { RecordSnapshot } from './core/types';
import type { SkillConnectionInboxItem } from './skill-connection-inbox';
import type { SkillNodeEvent } from './skill-events';

export const CONNECTION_BATCH_EVENTS = 50;
export const CONNECTION_BATCH_BYTES = 32 * 1024;
export const CONNECTION_SCRIPT_MERGE_MS = 25_000;
export const CONNECTION_MERGE_MS = 3 * 60_000;
export const CONNECTION_MAX_MERGE_MS = 4 * CONNECTION_MERGE_MS;
export interface ConnectionInput {
  row: RecordSnapshot<SkillConnectionInboxItem>;
  event: SkillNodeEvent;
  scriptNote?: string;
}

export const automaticInput = (item: SkillConnectionInboxItem) => item.name !== 'user.message';
/** Explicit requests keep their own native identity. Session facts can share a wake, never lose a fact. */
export const notificationInput = ({ row, event }: ConnectionInput) => automaticInput(row.value)
  && event.origin !== 'user'
  && (!event.targetConnectionId || !!event.sessionSource);

export const effectiveCauseChain = (event: SkillNodeEvent, connectionId: string): readonly string[] =>
  (event.handoff?.connectionId === connectionId || (event.handoff?.sessionId && event.handoff.connectionId))
    && event.cause?.chain.at(-1) === event.handoff.connectionId
    ? event.cause.chain.slice(0, -1) : event.cause?.chain ?? [];

export function connectionInputContent(inputs: readonly ConnectionInput[]): string {
  const groups: ConnectionInput[][] = [];
  const byObject = new Map<string, ConnectionInput[]>();
  for (const input of inputs) {
    const objectId = input.event.objectId ?? input.row.value.objectId;
    if (objectId && notificationInput(input)) {
      const key = JSON.stringify([input.event.noteId, objectId]);
      const existing = byObject.get(key);
      if (existing) { existing.push(input); continue; }
      const group = [input];
      byObject.set(key, group);
      groups.push(group);
    } else {
      groups.push([input]);
    }
  }
  const lines = groups.map(group => {
    const latest = group.at(-1)!;
    const { event } = latest;
    const fallbackTitle = !event.objectLabel && event.payload && typeof event.payload === 'object' && !Array.isArray(event.payload)
      && typeof (event.payload as Record<string, unknown>).title === 'string'
      ? String((event.payload as Record<string, unknown>).title).trim().slice(0, 160) || undefined
      : undefined;
    if (group.length === 1) {
      const effectiveLabel = event.objectLabel ?? fallbackTitle;
      return JSON.stringify({
        eventId: event.id, noteId: event.noteId, name: event.name, occurredAt: event.occurredAt,
        objectId: event.objectId, ...(effectiveLabel ? { objectLabel: effectiveLabel } : {}), objectRevision: event.objectRevision,
        ...(latest.scriptNote ? { scriptNote: latest.scriptNote } : {}),
      });
    }
    const label = event.objectLabel ?? fallbackTitle ?? group.findLast(item => item.event.objectLabel)?.event.objectLabel ?? event.objectId ?? '';
    const revision = event.objectRevision ?? group.findLast(item => item.event.objectRevision)?.event.objectRevision;
    const notes = group.flatMap(item => item.scriptNote ? [item.scriptNote] : []);
    return JSON.stringify({
      eventId: event.id, eventIds: group.map(item => item.event.id), count: group.length,
      noteId: event.noteId, name: event.name, occurredAt: event.occurredAt,
      objectId: event.objectId, ...(label ? { objectLabel: label } : {}), ...(revision ? { objectRevision: revision } : {}),
      summary: `${label}: ${group.length} changes${revision ? `, latest revision ${revision}` : ''}`,
      ...(notes.length ? { scriptNote: notes.join(' ') } : {}),
    });
  });
  return `成员事件（资料，按接收顺序，共 ${inputs.length} 条）：\n` + lines.join('\n')
    + '\n每条事件均已保存，合批只减少唤醒次数，不表示事件相互替代或业务已完成。'
    + '\n完整事件可用 connection.event({eventId}) 逐条读取。'
    + (inputs.some(input => input.scriptNote) ? '\nconnection.ts 已有处理回执；成功过的写操作不要重做，先核对当前对象和 connection.history。' : '');
}

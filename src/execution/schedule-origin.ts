import { notificationHref } from '../author-notifications';
import {createHash} from 'node:crypto';
import {canonical, type ResourceValue} from '../resources/types';
import type {ScheduleTarget} from '../core/types';

/** Bind a user-origin schedule approval only to the exact action and input. */
export function scheduleActionOrigin(target: ScheduleTarget): string | undefined {
  if (target.reminder !== undefined) {
    const reminder = target.reminder;
    if (!reminder || typeof reminder.content !== 'string' || !reminder.content.trim() || Buffer.byteLength(reminder.content, 'utf8') > 256 * 1024) throw new Error('提醒需要 256 KiB 以内的非空文本');
    if (['prompt', 'action', 'query', 'connectionId', 'sessionId', 'agentObjectId', 'agentConnectionId', 'input'].some(key => target[key] !== undefined)) throw new Error('固定提醒不能混用模型、动作或连线目标');
    if (!target.noteId && !target.desktopId) throw new Error('固定提醒需要所属桌面或便笺');
    return createHash('sha256').update(canonical(['reminder', target.desktopId ?? null, target.noteId ?? null, reminder.content, notificationHref(reminder.href)])).digest('hex');
  }
  if (!target.noteId || !target.action) return;
  return createHash('sha256').update(canonical([target.noteId,target.action,(target.input ?? {}) as ResourceValue])).digest('hex');
}

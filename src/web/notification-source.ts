import type { NotificationSummary } from './api';
import { ui } from './ui-copy';

export const notificationSourceLabel = (item: NotificationSummary) => ui(({ schedule: '定时任务', note: '便笺', connection: '连线', conversation: '对话', system: '系统' } as const)[item.source ?? (item.noteId ? 'note' : item.target?.type === 'conversation' ? 'conversation' : 'system')]);

import { AlertCircle, Bell, Check, CircleHelp } from 'lucide-react';
import type { NotificationSummary } from './api';
import { ui } from './ui-copy';
export function notificationAppearance(item: Pick<NotificationSummary, 'kind' | 'sourceStatus'>) {
  if (item.sourceStatus === 'failed') return { Icon: AlertCircle, tone: 'failed', label: ui('失败') };
  if (item.sourceStatus === 'completed') return { Icon: Check, tone: 'completed', label: ui('已完成') };
  if (item.sourceStatus === 'ambiguous' || item.sourceStatus === 'blocked') return { Icon: AlertCircle, tone: 'action', label: ui('待核对') };
  if (item.kind === 'action') return { Icon: CircleHelp, tone: 'action', label: ui('需要处理') };
  return { Icon: Bell, tone: 'info', label: ui('告知') };
}
export function NotificationIcon({ item, size = 17, className }: { item: Pick<NotificationSummary, 'kind' | 'sourceStatus'>; size?: number; className?: string }) {
  const { Icon, tone, label } = notificationAppearance(item);
  return <Icon size={size} className={className} data-notification-status={tone} aria-label={label} />;
}

import { Button } from '@realiz3r/worka-ui/components/ui/button';
import { ui } from './ui-copy';
import { AlertCircle, Check, Info, X } from 'lucide-react';

export type ToastTone = 'success' | 'warning' | 'info';

export function FeedbackNotice({ message, tone = 'success', action, onClose }: {
  message: string;
  tone?: ToastTone;
  action?: { label: string; onPress: () => void };
  onClose?: () => void;
}) {
  const Icon = tone === 'warning' ? AlertCircle : tone === 'info' ? Info : Check;
  return <div className="workbench-toast" data-tone={tone} role={tone === 'warning' ? 'alert' : 'status'}>
    <Icon size={15} />
    <span>{message}</span>
    {action && <Button size="sm" variant="ghost" className="workbench-toast-action" onClick={action.onPress}>{action.label}</Button>}
    {onClose && <Button size="sm" variant="ghost" className="workbench-toast-close" aria-label={ui("关闭提示")} onClick={onClose}><X size={14} /></Button>}
  </div>;
}

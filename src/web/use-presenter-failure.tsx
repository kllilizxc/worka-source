import { useState } from 'react';
import { FeedbackNotice } from './FeedbackNotice';
import { failureMessage } from './view-model';
import { ui } from './ui-copy';

/** App-owned presentation failure, independent of workspace data reads. A
 * stopped presenter needs a user-requested page reload, not a resource retry. */
export function usePresenterFailure() {
  const [error, report] = useState<string | null>(null);
  return {
    report,
    notice: error === null ? null : <FeedbackNotice tone="warning"
      message={failureMessage(ui('桌面绘制已停止，请刷新页面'), error)}
      action={{ label: ui('刷新页面'), onPress: () => window.location.reload() }}
      onClose={() => report(null)} />,
  };
}

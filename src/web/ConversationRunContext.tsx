import { useHostLocale } from './locales';
import { ui } from './ui-copy';
import { History } from "lucide-react";
import { RunTimeline } from "./RunTimeline";

/** "相关运行" in the conversation window: the run this conversation was opened about. */
export function ConversationRunContext({ runId }: { runId: string }) {
  useHostLocale();
  return <details className="conversation-run-context">
    <summary><History size={13} aria-hidden="true" />{ui.rich("相关运行")}</summary>
    <div className="conversation-run-context-body"><RunTimeline runId={runId} variant="page" /></div>
  </details>;
}

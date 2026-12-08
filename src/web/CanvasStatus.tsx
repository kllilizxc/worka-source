import { useHostLocale } from './locales';
import { ui } from './ui-copy';
import { AlertCircle, RotateCcw } from "lucide-react";

type CanvasStatusProps =
  | { state: "loading" }
  | { state: "error"; error: string; onRetry: () => void };

/** Loading and failure of the desk snapshot. An empty desk is the conversation panel's own composition, not a status. */
export function CanvasStatus(props: CanvasStatusProps) {
  useHostLocale();
  return <section className={`canvas-status canvas-status-${props.state}`} onPointerDown={event => event.stopPropagation()}>
    {props.state === "loading" ? <div className="canvas-loading" role="status" aria-live="polite" aria-label={ui("正在同步")} /> : <div className="canvas-status-content" role="alert">
      <AlertCircle className="canvas-status-error-icon" size={28} aria-hidden="true" />
      <h1>{ui.rich("桌面暂时未能加载")}</h1>
      <p>{props.error}</p>
      <button className="canvas-retry-button" onClick={props.onRetry}><RotateCcw size={16} />{ui.rich("重新加载")}</button>
    </div>}
  </section>;
}

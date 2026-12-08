import { Button } from "@realiz3r/worka-ui";
import { ui } from './ui-copy';
import { useWorkbenchClient } from './connection-context';
import { useEffect, useState } from 'react';
import type { ConversationReferenceOwner, ConversationReferenceScreenshot } from '../conversation-reference-contract';

/** The captured image belongs to its frozen owner, never the currently active canvas. */
export function ReferenceScreenshot({ owner, referenceId, screenshot }: {
  owner: ConversationReferenceOwner; referenceId: string; screenshot: ConversationReferenceScreenshot;
}) {
  const client = useWorkbenchClient();
  const [open, setOpen] = useState(false);
  const [retry, setRetry] = useState(0);
  const [url, setUrl] = useState<string>();
  const [error, setError] = useState('');
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    let objectUrl: string | undefined;
    setUrl(undefined); setError('');
    void (async () => {
      try {
        const query = new URLSearchParams({ ...owner, referenceId });
        const response = await client.transport.fetch(`reference-images/${encodeURIComponent(screenshot.assetId)}?${query}`, {
          headers: { 'x-workbench-token': client.transport.token?.() ?? '' }, signal: controller.signal,
        });
        if (!response.ok) throw new Error(ui("截图读取失败，请重试"));
        const blob = await response.blob();
        if (controller.signal.aborted) return;
        if (blob.type !== screenshot.mediaType) throw new Error(ui("截图格式无效，请重试"));
        objectUrl = URL.createObjectURL(blob); setUrl(objectUrl);
      } catch (cause) {
        if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : ui("截图读取失败，请重试"));
      }
    })();
    return () => { controller.abort(); if (objectUrl) URL.revokeObjectURL(objectUrl); };
  }, [open, retry, owner.desktopId, owner.sessionId, referenceId, screenshot.assetId, screenshot.mediaType]);
  return <div className="conversation-reference-screenshot">
    <Button size="sm" variant="ghost" aria-expanded={open} onClick={() => setOpen(value => !value)}>{open ? ui("收起截图") : ui("查看截图")}</Button>
    {open && <div aria-busy={!url && !error}>
      {error ? <span role="alert">{error}<Button size="sm" variant="ghost" onClick={() => setRetry(value => value + 1)}>{ui.rich("重试截图")}</Button></span>
        : url ? <img src={url} alt={ui("添加引用时保存的截图")} onError={() => setError(ui("截图无法显示，请重试"))} />
          : <span role="status">{ui.rich("正在读取截图…")}</span>}
    </div>}
  </div>;
}

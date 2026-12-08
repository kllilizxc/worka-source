import { LoaderCircle } from "lucide-react";
import { Button, Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@realiz3r/worka-ui";
import { useHostLocale } from './locales';
import { ui } from './ui-copy';
import { useRef, useState } from 'react';
import type { NoteSummary } from './api';
import { errorMessage } from './view-model';
import { useEscapeBack, escapeLayer } from './use-escape-back';

export function DeleteNoteDialog({ note, onDelete, onClose }: {
  note: NoteSummary;
  onDelete: (note: NoteSummary) => Promise<void>;
  onClose: () => void;
}) {
  useHostLocale();
  const submitting = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEscapeBack(true, escapeLayer.confirmation, () => { if (submitting.current) return false; onClose(); });
  const confirm = async () => {
    if (submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setError(null);
    try {
      await onDelete(note);
      onClose();
    } catch (cause) {
      setError(errorMessage(cause, ui("删除失败，请重试")));
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  };
  return <Dialog open onOpenChange={open => { if (!open && !submitting.current) onClose(); }}>
    <DialogContent showCloseButton={!busy} container={document.querySelector('dialog[open]')} onEscapeKeyDown={(event) => {if (busy) event.preventDefault();}} onPointerDownOutside={(event) => {if (busy) event.preventDefault();}}>
      <DialogHeader>
        <DialogTitle>{ui.rich("删除“{p0}”？", { p0: note.title })}</DialogTitle></DialogHeader>
          <div className="delete-note-copy">
            <p>{ui.rich("它的计划和连线会一并移除，无法恢复。历史对话和已保存的数据会保留。")}</p>
            {error && <p className="error-copy" role="alert">{error}</p>}
          </div>
          <DialogFooter>
            <Button autoFocus variant="ghost" disabled={busy} onClick={onClose}>{ui.rich("取消")}</Button>
            <Button variant="destructive" disabled={busy} onClick={() => void confirm()}>{busy && <LoaderCircle size={16} className="animate-spin" />}{busy ? ui("正在删除…") : ui("删除便笺")}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>;
}

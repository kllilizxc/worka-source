import { Button } from "@realiz3r/worka-ui";
import { useHostLocale } from './locales';
import { ui } from './ui-copy';
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { ActionReviewPlan as ArchivePlan } from '../action-review';
import { useEscapeBack, escapeLayer } from './use-escape-back';

export function TaskArchiveDialog({plan,onChoose}: {plan:ArchivePlan;onChoose:(choice:boolean|null)=>void}) {
  useHostLocale();
  const dialog = useRef<HTMLDialogElement>(null);
  useEscapeBack(true, escapeLayer.confirmation, () => onChoose(null), dialog);
  useEffect(()=>{
    const element=dialog.current!, previous=document.activeElement;
    element.showModal();
    return ()=>{element.close();if(previous instanceof HTMLElement && previous.isConnected) previous.focus();};
  },[]);
  return <dialog ref={dialog} className="confirm-dialog task-archive-dialog" aria-labelledby="task-archive-title" onCancel={event=>{event.preventDefault();onChoose(null);}}>
    <h3 id="task-archive-title">{ui.rich("是否同步归档关联项？")}</h3>
    <p>{ui.rich("当前操作：{p0}", { p0: plan.sources.map(item=>item.label).join('、') })}</p>
    <div style={{maxHeight:'40vh',minHeight:0}} className="overflow-auto">
      {plan.related.length ? <ul>{plan.related.map(item=><li key={JSON.stringify([item.kind,item.noteId,item.id])}><strong>{item.kindLabel ?? item.kind}</strong><span>{item.label}</span></li>)}</ul> : <p>{ui.rich("没有找到尚未归档的关联项。")}</p>}
      {plan.warnings.map(warning=><p key={warning}>{warning}</p>)}
    </div>
    <div className="confirm-dialog-actions">
      <Button size="sm" variant="ghost" autoFocus onClick={()=>onChoose(null)}>{ui.rich("取消")}</Button>
      <Button size="sm" variant="secondary" onClick={()=>onChoose(false)}>{ui.rich("仅处理当前项")}</Button>
      {plan.related.length>0 && <Button size="sm" variant="default" onClick={()=>onChoose(true)}>{ui.rich("同步归档关联项")}</Button>}
    </div>
  </dialog>;
}

export function useArchiveConfirmation() {
  useHostLocale();
  const [plan,setPlan] = useState<ArchivePlan|null>(null);
  const pending = useRef<((choice:boolean|null)=>void)|null>(null);
  const choose = (choice:boolean|null)=>{const resolve=pending.current;pending.current=null;setPlan(null);resolve?.(choice);};
  useEffect(()=>()=>{pending.current?.(null);pending.current=null;},[]);
  const confirm = (next:ArchivePlan)=>new Promise<boolean|null>(resolve=>{
    pending.current?.(null);pending.current=resolve;setPlan(next);
  });
  return {confirm,dialog:plan?createPortal(<TaskArchiveDialog plan={plan} onChoose={choose}/>,document.body):null};
}

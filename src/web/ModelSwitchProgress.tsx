import { LoaderCircle } from "lucide-react";
import { Button } from "@realiz3r/worka-ui";
import { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { FocusScope, VisuallyHidden } from 'react-aria';
import { AlertCircle, Repeat2 } from 'lucide-react';
import type { SessionSwitch, SwitchChoice } from '../session-switch-contract';
import { PanelHeader } from './PanelChrome';
import { useEscapeBack, escapeLayer } from './use-escape-back';
import { useHostLocale } from './locales';
import { ui } from './ui-copy';

const steps = [
  ['waiting', '等待当前工作结束'],
  ['preparing', '读取当前上下文'],
  ['summarizing', '生成交接文档'],
  ['starting', '准备新模型会话'],
  ['committing', '同步任务与对话关联'],
] as const;
type Step = (typeof steps)[number] | readonly ['continuing', '恢复草稿'];
type Choose = (operation: SessionSwitch, choice: SwitchChoice) => Promise<unknown>;

const dismissedFailedIds = new Set<string>();

/** Core's durable progress is available even when publishing into a running native turn is unsafe. */
export function ModelSwitchProgress({ operation: current, onChoose, awaitingContinuation = false, stale = false }: { operation?: SessionSwitch; onChoose: Choose; awaitingContinuation?: boolean; stale?: boolean }) {
  useHostLocale();
  const confirmedId = useRef<string | undefined>(undefined);
  if (current && !stale) confirmedId.current = current.id;
  else if (!current && !stale && !awaitingContinuation) confirmedId.current = undefined;
  const activeCurrent = current && (!stale || confirmedId.current === current.id) ? current : undefined;
  const retained = useRef<SessionSwitch | undefined>(undefined);
  if (activeCurrent) {
    retained.current = activeCurrent.phase === 'choosing' || activeCurrent.phase === 'failed'
      ? undefined
      : activeCurrent.phase === 'completed'
        ? (retained.current?.id === activeCurrent.id ? activeCurrent : undefined)
        : activeCurrent;
  } else if (!awaitingContinuation && !stale) {
    retained.current = undefined;
  }
  const operation = activeCurrent ?? retained.current;
  const [dismissed, setDismissed] = useState('');
  const notice = operation ? `${operation.id}:${operation.error ?? ''}` : '';
  const failed = operation?.phase === 'failed';
  const isDismissed = !!operation && (dismissed === notice || (failed && dismissedFailedIds.has(operation.id)));
  const visible = !!operation && (operation.phase !== 'completed' || awaitingContinuation) && !(failed && isDismissed);
  const expanded = visible && !isDismissed;
  const minimize = () => {
    if (operation?.phase === 'failed') dismissedFailedIds.add(operation.id);
    setDismissed(notice);
  };
  if (!visible) return null;
  return createPortal(<>
    {expanded ? <SwitchDialog key={operation.id} operation={operation} onClose={minimize} onChoose={onChoose} continuing={awaitingContinuation} /> :
      <Button className="model-switch-reminder" variant="secondary" onClick={() => setDismissed('')}>
        <span aria-hidden="true">{operation.error || operation.phase === 'failed' ? <AlertCircle size={16} /> : <LoaderCircle size={16} className="animate-spin" />}</span>
        {operation.error || operation.phase === 'failed' ? ui('模型切换未完成') : ui('正在切换模型')}
        <span>{ui('查看进度')}</span>
      </Button>}
  </>, document.body);
}

function SwitchDialog({ operation, onClose, onChoose, continuing }: { operation: SessionSwitch; onClose(): void; onChoose: Choose; continuing: boolean }) {
  const dialog = useRef<HTMLDialogElement>(null), titleId = useId(), descriptionId = useId();
  const [now, setNow] = useState(Date.now());
  const stopped = !!operation.error || operation.phase === 'failed';
  const choosing = operation.phase === 'choosing' && !continuing;
  const visibleSteps = (operation.contextMode ?? 'summary') === 'summary' ? steps : steps.filter(([phase]) => phase !== 'summarizing');
  const index = continuing ? visibleSteps.length : visibleSteps.findIndex(([phase]) => phase === operation.phase);
  const [pending, setPending] = useState(false), [error, setError] = useState('');
  const choose = async (choice: SwitchChoice) => {
    if (pending) return;
    setPending(true); setError('');
    try { await onChoose(operation, choice); }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setPending(false); }
  };
  const dismiss = () => {
    if (pending) return false;
    if (choosing) { void choose('cancel'); return false; }
    onClose();
    if (operation.phase === 'failed') void onChoose(operation, 'cancel').catch(() => {});
  };
  useEscapeBack(true, escapeLayer.confirmation, dismiss, dialog);
  useEffect(() => {
    const element = dialog.current!, previous = document.activeElement;
    element.showModal();
    return () => { element.close(); if (previous instanceof HTMLElement && previous.isConnected) previous.focus(); };
  }, []);
  useEffect(() => {
    if (stopped || choosing) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [stopped, choosing]);
  const seconds = operation.phaseStartedAt === undefined ? undefined : Math.max(0, Math.floor((now - operation.phaseStartedAt) / 1000));
  const labelFor = ([phase, label]: Step) => ui(phase === 'preparing'
    ? operation.contextMode === 'empty' ? '准备空上下文' : operation.contextMode === 'direct' ? '准备当前上下文' : label
    : label);
  const progressSteps: readonly Step[] = [...visibleSteps, ['continuing', '恢复草稿']];
  const currentLabel = continuing ? ui('恢复草稿') : index >= 0 ? labelFor(visibleSteps[index]!) : ui('正在切换模型');
  return <dialog ref={dialog} className="confirm-dialog model-switch-dialog" data-stopped={stopped || undefined} aria-labelledby={titleId} aria-describedby={descriptionId}
    onCancel={event => { event.preventDefault(); dismiss(); }}>
    <FocusScope contain>
    <PanelHeader icon={stopped ? <AlertCircle size={18} /> : <Repeat2 size={18} />} title={<span id={titleId}>{stopped ? ui('模型切换未完成') : ui('切换模型')}</span>}
      subtitle={<span className="model-switch-target">{[operation.model.model, operation.model.reasoningEffort].filter(Boolean).join(' · ')}</span>}
      onClose={dismiss} closeLabel={choosing ? ui('取消切换') : operation.phase === 'failed' ? ui('关闭') : ui('收起进度')} />
    {choosing ? <div className="model-switch-choices">
      <Button className="model-switch-choice" variant="default" disabled={pending} onClick={() => { void choose('direct'); }}>
        {ui('直接继续')}
      </Button>
      <Button className="model-switch-choice" variant="secondary" disabled={pending} onClick={() => { void choose('summary'); }}>
        {ui('总结继续')}
      </Button>
      <Button className="model-switch-choice" variant="secondary" disabled={pending} onClick={() => { void choose('empty'); }}>
        {ui('空白继续')}
      </Button>
    </div> : <>{!stopped && <div className="model-switch-progress">
      <div className="model-switch-current" role="status"><LoaderCircle size={16} className="animate-spin" /><span>{currentLabel}</span>
        <span className="model-switch-count" aria-hidden="true">{index + 1} / {progressSteps.length}</span>
      </div>
      <ol className="model-switch-steps" aria-label={ui('切换进度')}>
      {progressSteps.map((entry, step) => <li key={entry[0]} data-state={index === step ? 'current' : index > step ? 'done' : 'pending'} aria-current={index === step ? 'step' : undefined}>
        <VisuallyHidden>{labelFor(entry)}</VisuallyHidden>
      </li>)}
      </ol>
      <div className="model-switch-meta">
        <span>{operation.phase === 'waiting' && !continuing ? ui('当前任务结束后继续') : operation.phase === 'summarizing' && !continuing ? ui('最多等待 2 分钟') : ui('完成后自动接续')}</span>
        {seconds !== undefined && <span className="model-switch-time" aria-live="off">{ui('已等待 {p0} 秒', { p0: seconds })}</span>}
      </div>
    </div>}
    {stopped && <div className="model-switch-detail" role="alert"><strong>{operation.error}</strong><p>{operation.phase === 'committing'
      ? ui('请重新选模型重试，完成前暂不能发送。')
      : ui('原会话可继续对话，也可重新选模型重试。')}</p></div>}</>}
    {error && <p className="model-switch-error" role="alert">{error}</p>}
    <footer className="model-switch-footer"><p id={descriptionId}>{ui('保留历史与草稿')}</p>
      {!choosing && <Button variant="ghost" onClick={dismiss}>{operation.phase === 'failed' ? ui('关闭') : stopped ? ui('收起') : ui('在后台继续')}</Button>}
    </footer>
    </FocusScope>
  </dialog>;
}

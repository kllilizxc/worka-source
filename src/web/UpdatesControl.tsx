import { Button, Input, Label } from "@realiz3r/worka-ui";
import { Switch } from "@realiz3r/worka-ui/components/ui/switch";
import { uiLocale } from './ui-copy';
import { useHostLocale } from './locales';
import { ui } from './ui-copy';
import { useWorkbenchClient, useWorkbenchRpc } from './connection-context';
import './desktop-api';
import { sameUpdateTarget, updateRows } from '../updates/rows';
import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Download, Layers3, LoaderCircle, CircleAlert, ChevronRight, RefreshCw, Settings } from 'lucide-react';
import { PanelHeader } from './PanelChrome';
import type { ResourceClient } from './resource-client';
import type { UpdateConfig, UpdateStatus, UpdateView } from '../updates/types';
import { ProfileTile } from './ProfileTile';
import { errorMessage, relativeTime } from './view-model';
import { NoteIcon } from '../../sdk/react/src/note-icon';
import { sourceSettings } from '../updates/source-settings';
import { formatRepositorySource, editedRepositorySource } from '../updates/repository-source';
import { WorkaMark } from './WorkaMark';
import { UpdateProgress, hostUpdateDescription, noteUpdateDescription, noteUpdateProgress } from './UpdateProgress';
import { progressPercent } from '../updates/download-progress';
import type { HostUpdateView } from '../updates/host-update';
import { backendUpdatePrompt } from '../updates/backend-update';
import { useEscapeBack, escapeLayer } from './use-escape-back';

/** Translate the host's structured prefix while preserving the check's own name. */
function updateDiagnostic(text: string) {
  const prefix = '候选验证失败：';
  return text.startsWith(prefix) ? ui('候选验证失败：{p0}', { p0: ui.known(text.slice(prefix.length)) }) : ui.known(text);
}

const labels: Record<UpdateStatus, string> = {
  get checking() { return ui("检查中"); },
  get current() { return ui("已是最新"); },
  get available() { return ui("可更新"); },
  get diverged() { return ui("版本分叉，需要合并"); },
  get unknown() { return ui("版本待确认"); },
  get queued() { return ui("更新中"); },
  get updating() { return ui("更新中"); },
  get 'needs-input'() { return ui("需要你的选择"); },
  get completed() { return ui("已完成"); },
  get failed() { return ui("未完成，旧版仍可用"); },
  get interrupted() { return ui("未完成，旧版仍可用"); },
  get paused() { return ui("已暂停"); },
  get 'no-source'() { return ui("无更新来源"); },
};

/** `quiet` hides a plain "new version" badge (a young workbench); states that need the user, and the menu command, still show. */
export function UpdatesControl({ queries, desktopId, quiet = false, onOpenSession, onManualBackendUpdate, onUpdateCountChange }: {
  queries: ResourceClient;
  desktopId?: string;
  quiet?: boolean;
  onOpenSession?: (id: string) => void;
  onManualBackendUpdate?: (prefill: string) => boolean | void;
  onUpdateCountChange?: (count: number) => void;
}) {
  useHostLocale();
  const rpc = useWorkbenchRpc();
  const desktopShell = useWorkbenchClient().transport.connectionId === 'local' ? window.workaDesktop : undefined;
  const [host, setHost] = useState<HostUpdateView>();
  const hostCall = (method: string, input?: { target?: string }): Promise<HostUpdateView> => desktopShell ? desktopShell.call(method, input) : rpc(method as 'hostUpdates.get', {});
  const checkUpdates = async (): Promise<UpdateView> => {
    const [notes, installed] = await Promise.all([rpc('updates.check', {}), hostCall('hostUpdates.check')]);
    setHost(installed);
    return notes;
  };
  const [view, setView] = useState<UpdateView>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [pausing, setPausing] = useState(false);
  const actionSequence = useRef(0);
  const [open, setOpen] = useState(false);
  const [editingGitHubAuthorization, setEditingGitHubAuthorization] = useState(false);
  const [githubToken, setGitHubToken] = useState('');
  const [settings, setSettings] = useState(false);
  const [config, setConfig] = useState<UpdateConfig>();
  const pollHostProgress = open && !settings && !host?.paused && host?.status === 'downloading';
  useEffect(() => {
    if (desktopShell) {
      let disposed = false, reading = false, refreshAgain = false;
      const refresh = async () => {
        if (disposed) return;
        if (reading) { refreshAgain = true; return; }
        reading = true;
        try { const next = await desktopShell.call('hostUpdates.get'); if (!disposed) setHost(next); }
        catch (cause) { if (!disposed) setError(errorMessage(cause)); }
        finally { reading = false; if (refreshAgain && !disposed) { refreshAgain = false; void refresh(); } }
      };
      const unsubscribe = desktopShell.onHostUpdate?.(() => { void refresh(); });
      void refresh();
      const timer = pollHostProgress ? setInterval(() => { if (!document.hidden) void refresh(); }, 1000) : undefined;
      return () => { disposed = true; clearInterval(timer); unsubscribe?.(); };
    }
    const resource = queries.get<HostUpdateView>('hostUpdates.get', {});
    return resource.subscribe(() => { const state = resource.get(); if (state.value && typeof state.value.current === 'string') setHost(state.value); });
  }, [queries, desktopShell, pollHostProgress]);
  const dialog = useRef<HTMLDialogElement>(null);
  const back = () => { if (editingGitHubAuthorization) { setGitHubToken(''); setEditingGitHubAuthorization(false); } else if (settings) setSettings(false); else setOpen(false); };
  useEscapeBack(open, escapeLayer.confirmation, back, dialog, () => setOpen(false));
  useEffect(() => {
    const resource = queries.get<UpdateView>('updates.get', {});
    return resource.subscribe(() => { const state = resource.get(); if (state.value) setView(state.value); if (state.error) setError(String(state.error)); });
  }, [queries]);
  const [revealed, setRevealed] = useState(false);
  useEffect(() => { if (open) { setRevealed(true); dialog.current?.showModal(); dialog.current?.focus(); } else { setGitHubToken(''); setEditingGitHubAuthorization(false); dialog.current?.close(); } }, [open]);
  const items = useMemo(() => updateRows(view), [view]);
  const unknownItems = view?.items.filter(item => item.status === 'unknown') ?? [];
  const unknownCount = unknownItems.length;
  const unknownErrors = useMemo(() => [...new Set(unknownItems.map(item => item.error?.trim()).filter((value): value is string => !!value))], [view]);
  const hostAvailable = !!host?.target && !['current', 'completed'].includes(host.status);
  const updateCount = items.length + (hostAvailable ? 1 : 0);
  const updateError = error;
  useEffect(() => { onUpdateCountChange?.(updateCount); }, [onUpdateCountChange, updateCount]);
  const sourceRows = useMemo(() => view ? sourceSettings(view.items, view.config) : [], [view]);
  const available = items.filter(item => item.kind !== 'plugin' && (item.status === 'available' || item.status === 'diverged'));
  const roundItems = view?.round?.items ?? [];
  const paused = !!view?.round?.paused;
  const running = !paused && (view?.sessionStatus === 'running' || (view?.round?.phase === 'active' && roundItems.some(item => ['queued', 'updating'].includes(item.status))));
  const current = running ? roundItems.find(item => item.status === 'updating') : undefined;
  const completed = roundItems.filter(item => item.status === 'completed').length;
  const interactions = view?.interactions ?? [];
  const pendingPermissionItems = roundItems.filter(item => item.status === 'needs-input' && !!item.pendingPermissions);
  const needsInput = interactions.some(item => item.kind === 'question');
  const needsApproval = interactions.some(item => item.kind === 'approval') || pendingPermissionItems.length > 0;
  const interrupted = !running && !paused && items.some(item => item.status === 'interrupted');
  const diverged = items.some(item => item.status === 'diverged');
  const failed = items.some(item => item.status === 'failed');
  const hostRunning = host?.status === 'downloading' && !host.paused;
  const anyRunning = running || hostRunning;
  const anyPaused = paused || !!host?.paused;
  const anyFailed = failed || host?.status === 'failed';
  const activeRound = !!view?.round && view.round.phase !== 'finished';
  const multipleNotes = roundItems.length > 1;
  const noteWorkActive = running && !needsInput && !needsApproval;
  const hostDescription = host ? hostUpdateDescription(host) : '';
  const hostPercent = host?.status === 'ready' ? 100 : host?.progress?.stage === 'downloading' ? progressPercent(host.progress.percent) : undefined;
  const triggerLabel = needsApproval ? ui("需要权限审批") : needsInput ? ui("需要你的选择") : anyPaused ? ui("更新已暂停") : anyRunning ? ui("正在更新") : interrupted || anyFailed ? ui("更新未完成") : diverged ? ui("版本需要合并") : ui("有新版本");
  const alert = updateCount > 0 && (!quiet || revealed || anyPaused || anyRunning || needsApproval || needsInput || interrupted || anyFailed);
  const StatusIcon = !alert ? RefreshCw : needsInput || needsApproval ? CircleAlert : anyRunning ? LoaderCircle : interrupted || anyFailed || anyPaused ? CircleAlert : Download;
  const triggerTone = needsInput || needsApproval || anyPaused ? 'warning' : anyRunning ? 'accent' : interrupted || diverged ? 'warning' : anyFailed ? 'danger' : 'accent';
  const roundLabel = paused ? ui("已由你暂停") : needsApproval ? ui("等待权限审批") : needsInput ? ui("需要你的选择") : running ? ui("正在更新") : interrupted || failed ? ui("未完成，旧版仍可用") : ui("更新完成");
  const openTechnicalRecord = () => { const id = view?.round?.sessionId; if (id && onOpenSession) { setOpen(false); onOpenSession(id); } };
  async function act(fn: () => Promise<UpdateView>, interrupt = false) {
    const sequence = ++actionSequence.current;
    if (interrupt) setPausing(true); else setBusy(true); setError('');
    try { const next = await fn(); if (sequence === actionSequence.current) setView(next); }
    catch (error) { if (sequence === actionSequence.current) setError(errorMessage(error)); }
    finally { if (interrupt) setPausing(false); else setBusy(false); }
  }
  useEffect(() => desktopShell?.onUpdates(() => { setOpen(true); void act(checkUpdates); }), []);
  const enqueue = (ids: string[]): Promise<UpdateView> => rpc('updates.enqueue', { ids, desktopId });
  return <>
    <ProfileTile className="updates-trigger" icon={<StatusIcon size={16} className={alert && anyRunning && !needsInput && !needsApproval ? 'updates-spinner' : undefined} />} title={ui("更新")}
      detail={alert ? triggerLabel : view?.checking ? ui("正在检查…") : updateCount ? ui("{p0} 个项目可更新", { p0: updateCount }) : ui("检查更新")}
      tone={alert ? triggerTone : 'neutral'} count={alert ? updateCount : 0} onClick={() => { setOpen(true); if (!updateCount && !view?.checking) void act(checkUpdates); }} />
    {createPortal(<dialog ref={dialog} tabIndex={-1} aria-label={ui("更新")} className="updates-dialog" onClick={event => { if (event.target === event.currentTarget) setOpen(false); }} onCancel={event => { event.preventDefault(); back(); }} onClose={() => setOpen(false)}>
      <PanelHeader icon={<Download size={18} />} title={settings ? ui("更新源") : ui("更新")} count={settings || !updateCount ? undefined : updateCount} onBack={settings ? () => setSettings(false) : undefined} backLabel={ui("返回更新列表")} closeLabel={ui("关闭更新")} onClose={() => setOpen(false)} />
      <div className="updates-scroll overflow-auto">
      {!settings && host && (hostAvailable || host.error) && <section className="updates-progress host-update-banner" aria-label={'Worka'} aria-live="polite">
        <div className="updates-session"><WorkaMark size={28} /><span className="updates-session-copy"><strong>Worka{host.target ? ` ${host.target}` : ''}</strong><span>{hostDescription}</span></span>
        {desktopShell && hostAvailable && !host.authorizationRequired && <Button size="sm" variant="secondary" disabled={busy} onClick={() => { setBusy(true); void hostCall(host.paused || host.status === 'available' || host.status === 'failed' ? 'hostUpdates.prepare' : 'hostUpdates.pause', { target: host.target }).then(setHost).catch((error) => setError(errorMessage(error))).finally(() => setBusy(false)); }}>{host.paused ? ui('继续更新') : host.status === 'available' || host.status === 'failed' ? ui('安装并重启') : ui('暂停更新')}</Button>}</div>
        {(host.status === 'downloading' || host.status === 'ready') && !host.command && <UpdateProgress value={hostPercent} active={!!hostRunning} description={hostDescription} />}
        {host.error && <p role="alert" className="updates-details is-error">{updateDiagnostic(host.error)}</p>}
        {desktopShell && host.authorizationRequired && (editingGitHubAuthorization ? <form className="updates-authorization" onSubmit={event => { event.preventDefault(); const token = githubToken; setGitHubToken(''); setBusy(true); setError(''); void desktopShell.call('github.updateCredential', { token }).then(next => { setHost(next); setEditingGitHubAuthorization(false); }).catch(() => setError(ui('凭据未保存，请稍后重试。'))).finally(() => setBusy(false)); }}>
          <p>{ui('使用对当前更新仓库具有 Contents 只读权限的 GitHub 细粒度令牌。内外版分别设置，凭据保存在本机宿主凭据存储中，不会发送到对话。')}</p>
          <Label className="grid gap-2"><span>{ui('GitHub 只读令牌')}</span><Input className="ui-field" type="password" autoComplete="new-password" spellCheck={false} placeholder={ui('输入 GitHub 细粒度令牌')} value={githubToken} onChange={(event) => setGitHubToken(event.currentTarget.value)} /></Label>
          <div className="updates-consent-actions"><Button type="submit" size="sm" variant="secondary" disabled={busy || !githubToken}>{ui('保存并检查')}</Button>
          <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => { setGitHubToken(''); setEditingGitHubAuthorization(false); }}>{ui('取消')}</Button></div>
        </form> : <Button size="sm" variant="secondary" onClick={() => setEditingGitHubAuthorization(true)}>{ui('设置 GitHub 更新授权')}</Button>)}
        {host.command && <div className="updates-restart"><p>{ui('停止 DSH，备份数据后运行下面的固定版本命令，再按原方式启动：')}</p><code>{host.command}</code></div>}
      </section>}
      {!settings && view?.round && activeRound && items.length > 0 && (multipleNotes || interactions.length > 0) && <section className="updates-progress updates-round" aria-live="polite">
        <div className="updates-session">
          <span className="updates-session-copy">
            <strong>{roundLabel}</strong>
            <span>{current ? `${current.name} · ${noteUpdateDescription(current)}` : needsApproval ? ui("等你批准权限") : needsInput ? ui("等待你的选择") : running ? ui("正在准备更新") : ui("{p0} / {p1} 个项目已完成", { p0: completed, p1: roundItems.length })}</span>
          </span>
          <span className="updates-round-meta" aria-label={ui("已完成 {p0} / {p1}", { p0: completed, p1: roundItems.length })}>{completed} / {roundItems.length}</span>
        </div>
        {multipleNotes && <UpdateProgress value={completed / roundItems.length * 100} active={noteWorkActive} description={ui("已完成 {p0} / {p1}", { p0: completed, p1: roundItems.length })} />}
        {interactions.map(interaction => <div className="updates-decision" key={interaction.id}>
          <span><strong>{interaction.kind === 'approval' ? ui("权限审批") : ui("需要你的选择")}</strong><span>{interaction.kind === 'question' ? interaction.questions?.map(question => question.question).join('；') : interaction.title}</span></span>
          <Button size="sm" variant="secondary" onClick={openTechnicalRecord}>{interaction.kind === 'approval' ? ui("处理权限审批") : ui("选择处理方式")}</Button>
        </div>)}
        {multipleNotes && (view.round.sessionId || running || paused) && <div className="updates-round-actions">
          {view.round.sessionId && <Button variant="ghost" size="sm" className="updates-session-link" onClick={openTechnicalRecord}>{ui.rich("查看过程")}<ChevronRight size={15} /></Button>}
          {running && <Button variant="ghost" size="sm" disabled={pausing} onClick={() => void act(() => rpc('updates.pause', { roundId: view.round!.id }), true)}>{ui.rich("暂停更新")}</Button>}
          {paused && <Button variant="secondary" size="sm" disabled={busy} onClick={() => void act(() => enqueue(roundItems.filter(item => item.status !== 'completed').map(item => item.id)))}>{ui.rich("继续更新")}</Button>}
        </div>}
      </section>}
      {!settings && (items.length > 1 || available.length > 0) && <div className="updates-section-heading"><h3>{ui("更新项目")}</h3>{available.length > 0 && <Button size="sm" variant="secondary" disabled={busy} onClick={() => void act(() => enqueue(available.map((item) => item.id)))}>{ui("全部更新")}</Button>}</div>}
      {updateError && <p role="alert" className="updates-error">{updateError}</p>}
        {settings && config ? <section className="updates-settings">
          {sourceRows.map((row) => <Label key={row.id} className="grid gap-2">
            <span>{row.name}{row.ids.length > 1 ? ui(" · 共用来源") : ''}</span><Input placeholder={ui("填写真实仓库地址，支持 @分支名")} value={formatRepositorySource(config.repositories[row.id] ?? row.source)} onChange={(event) => ((value) => setConfig((previous) => {
            if (!previous) return previous;
            const repositories = { ...previous.repositories };
            for (const id of row.ids) repositories[id] = { repository: value };
            return { ...previous, repositories };
          }))(event.currentTarget.value)} />{row.error && <small>{updateDiagnostic(row.error)}</small>}</Label>)}
          <p>{ui.rich("仓库地址可加 @分支（默认 main）；@提交固定版本。修改为 @main 后跟踪更新。留空恢复安装来源。")}</p>
          <Button size="sm" disabled={busy} onClick={() => void act(async () => { const repositories = Object.fromEntries(Object.entries(config.repositories).map(([id, source]) => [id, source.repository.trim() && source.ref === undefined && !source.pinned ? editedRepositorySource(source.repository) : source])); const next = await rpc('updates.configure', { config: { repositories } }); setSettings(false); return next; })}>{ui.rich("保存配置")}</Button>
        </section> : <div className="updates-list">
          {!items.length && ((!view?.checking && unknownCount > 0) || !hostAvailable && !host?.error) && <div className="updates-empty"><Download size={28} /><strong>{view?.checking ? ui("检查中") : unknownCount ? ui("版本待确认") : !view?.checkedAt ? ui("尚未检查") : ui("没有可更新的项目")}</strong><p role={!view?.checking && unknownCount ? 'status' : undefined}>{view?.checking ? ui("正在检查…") : unknownCount ? ui("{p0} 个项目无法检查；当前版本继续使用", { p0: unknownCount }) : ui("有新版本时，这里会提醒你。")}</p>{!view?.checking && unknownErrors.length > 0 && <p role="alert" className="updates-empty-error">{unknownErrors.length === 1 ? updateDiagnostic(unknownErrors[0]!) : ui("{p0}（另有 {p1} 类错误，可在源设置查看）", { p0: updateDiagnostic(unknownErrors[0]!), p1: unknownErrors.length - 1 })}</p>}</div>}
          {items.map(item => {
            const inRound = activeRound && roundItems.some(row => row.id === item.id && sameUpdateTarget(row, item));
            const singleNote = inRound && !multipleNotes && item.kind !== 'plugin';
            const showProgress = inRound && item.kind !== 'plugin' && ['updating', 'queued', 'paused', 'needs-input'].includes(item.status);
            const description = showProgress && paused ? ui('已暂停')
              : item.status === 'updating' && inRound && needsApproval ? ui('等待权限审批')
              : item.status === 'updating' && inRound && needsInput ? ui('需要你的选择')
              : ['updating', 'queued'].includes(item.status) ? noteUpdateDescription(item)
              : item.status === 'available' && item.customized ? ui("可合并更新（保留本地修改）")
              : labels[item.status];
            return <article key={item.id} className="updates-item" data-status={item.status} data-progress={showProgress || undefined}>
            <div className="updates-item-main">
              <div className={`updates-icon ${item.kind}`} aria-hidden="true">{item.icon ? <NoteIcon icon={item.icon} size={28} /> : <Layers3 size={23} />}</div>
              <div className="updates-item-copy"><strong>{item.name}</strong><span className="updates-kind" data-status={item.status}>{item.kind === 'plugin' ? `${ui("插件")} · ${ui("待手动更新")}` : description}</span></div>
              {singleNote && running && <Button size="sm" variant="secondary" disabled={pausing} onClick={() => void act(() => rpc('updates.pause', { roundId: view!.round!.id }), true)}>{ui('暂停更新')}</Button>}
              {singleNote && paused && <Button size="sm" variant="secondary" disabled={busy} onClick={() => void act(() => enqueue([item.id]))}>{ui('继续更新')}</Button>}
              {item.kind === 'plugin' ? <Button className="updates-item-action" size="sm" variant="secondary" disabled={busy || !onManualBackendUpdate} onClick={() => { if (onManualBackendUpdate?.(backendUpdatePrompt(item)) !== false) setOpen(false); }}>{ui("手动更新")}</Button> : ['available', 'diverged'].includes(item.status) && item.target && <Button className="updates-item-action" size="sm" variant="secondary" disabled={busy} onClick={() => void act(() => enqueue([item.id]))}>{item.status === 'diverged' ? ui("合并版本") : item.customized ? ui("合并更新") : ui("更新（单项）")}</Button>}
              {['failed', 'interrupted'].includes(item.status) && !running && !paused && <Button size="sm" variant="secondary" disabled={busy} onClick={() => void act(() => item.target ? enqueue([item.id]) : checkUpdates())}>{item.target ? ui.rich("重试更新") : ui("检查更新")}</Button>}
            </div>
            {showProgress && <UpdateProgress value={noteUpdateProgress(item)} active={noteWorkActive && item.status === 'updating'} description={description} />}
            {singleNote && view?.round?.sessionId && <Button variant="ghost" size="sm" className="updates-session-link" onClick={openTechnicalRecord}>{ui('查看过程')}<ChevronRight size={15} /></Button>}
            {item.pendingPermissions && <div className="updates-decision">
              <span><strong>{ui("新版请求新增权限：{p0}", { p0: [...item.pendingPermissions.capabilities, ...item.pendingPermissions.providers.map(p => p.packageName)].join('、') })}</strong></span>
              <div className="updates-consent-actions">
                <Button size="sm" variant="secondary" disabled={busy} onClick={() => void act(() => rpc('updates.decidePermissions', { itemId: item.id, hash: item.pendingPermissions!.hash, approve: true, roundId: view?.round?.id }))}>{ui("同意新权限并更新")}</Button>
                <Button size="sm" variant="ghost" disabled={busy} onClick={() => void act(() => rpc('updates.decidePermissions', { itemId: item.id, hash: item.pendingPermissions!.hash, approve: false, roundId: view?.round?.id }))}>{ui("拒绝并保留旧版")}</Button>
              </div>
            </div>}
            {item.kind === 'plugin' && <details className="updates-extra"><summary>{ui("查看详情")}</summary><p className="updates-details">{item.current ? ui("当前安装包版本 {p0}。来源有新提交，请在对话中准备并手动重载。", { p0: item.current }) : ui("请在对话中核对已保留的后台更新目标，准备后手动重载。")}</p></details>}
            {item.removedTag && <p className="updates-details">{ui("上游已删除 {p0} 标签。此更新使用安装时记录的提交作为合并基线。", { p0: item.removedTag })}</p>}
            {(item.error || ((item.kind === 'plugin' || ['needs-input', 'failed', 'interrupted'].includes(item.status)) && item.detail)) && <p className={`updates-details${item.error ? ' is-error' : ''}`}>{updateDiagnostic((item.error || item.detail)!)}</p>}
          </article>; })}
        </div>}
      </div>
      {!settings && <div className="updates-preference">
        <Label htmlFor="updates-auto-toggle" className="updates-preference-copy">
          <strong>{ui("自动更新")}</strong>
          <span>{ui("后台自动更新未修改的便笺；本地改过的保留在此手动合并。")}</span>
        </Label>
        <Switch id="updates-auto-toggle" checked={view?.config.autoUpdate !== false} disabled={busy || !view} onCheckedChange={checked => void act(() => rpc('updates.configure', { config: { autoUpdate: checked } }))} />
      </div>}
      {!settings && <footer className="updates-footer"><div className="updates-footer-actions"><Button size="sm" variant="ghost" disabled={busy || view?.checking} onClick={() => void act(checkUpdates)}><RefreshCw size={13} />{view?.checking ? ui("检查中") : ui("检查更新")}</Button><Button size="sm" variant="ghost" onClick={() => { setConfig(view?.config); setSettings(true); }}><Settings size={13} />{ui.rich("源设置")}</Button></div><small title={view?.checkedAt ? new Date(view.checkedAt).toLocaleString(uiLocale()) : undefined}>{view?.checkedAt ? ui("上次检查 {p0}", { p0: relativeTime(new Date(view.checkedAt).toISOString()) }) : ui("尚未检查")}</small></footer>}
    </dialog>, document.body)}
  </>;
}

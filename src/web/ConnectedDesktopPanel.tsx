import { LoaderCircle } from "lucide-react";
import { Button, Checkbox, Label, Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@realiz3r/worka-ui";
import { DesktopMonogram, displayDesktopName } from "./DesktopIdentity";
import { useHostLocale } from './locales';
import { ui } from './ui-copy';
import { ArrowLeft, Check, Cloud, Monitor, Plus, RefreshCw, Settings2, X } from 'lucide-react';
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { WorkaMark } from './WorkaMark';
import { PanelEmpty, StatusBadge } from './PanelChrome';
import { errorMessage } from './view-model';

export interface DesktopConnectionDescriptor {
  id: string;
  name: string;
  kind: 'local' | 'cloud' | 'remote';
  status: 'online' | 'connecting' | 'offline' | 'auth-required';
  transport?: import('./direct-link').OwnerPeerStatus;
  /** Display-safe explanation, never an endpoint, credential or raw response. */
  error?: string;
}
export interface ConnectedDesktopDescriptor { connectionId: string; id: string; name: string }
export interface ConnectedDesktopTarget { connectionId: string; desktopId: string }
type Action = () => void | Promise<void>;

/** Presentation-only contracts. The caller owns authenticated connections, reads,
 * cancellation, switching and persistence. Visibility is a display preference,
 * never an authorization boundary. IDs are scoped to their connection. */
export interface ConnectedDesktopPanelProps {
  /** Inside DesktopMenu, scrolling and footer actions belong to the unified menu shell. */
  embedded?: boolean;
  connections: readonly DesktopConnectionDescriptor[];
  desktops: readonly ConnectedDesktopDescriptor[];
  selected?: ConnectedDesktopTarget | null;
  /** Optional per-desktop secondary text (keyed by connectionId + desktopId) when connection context needs no repetition. */
  desktopSubtitles?: ReadonlyMap<string, string>;
  /** Supplied only after checking the current source's persisted core content. */
  savedDesktops?: readonly ConnectedDesktopTarget[];
  /** Undefined shows all supplied desktops; [] intentionally shows none. */
  visibleDesktops?: readonly ConnectedDesktopTarget[];
  loading?: boolean;
  error?: string;
  onSelect: (target: ConnectedDesktopTarget) => void | Promise<void>;
  onManageConnections: () => void;
  onCreateDesktop?: () => void;
  onRetry?: Action;
}

const statusText: Record<DesktopConnectionDescriptor['status'], string> = {
  get online() { return ui("在线"); }, get connecting() { return ui("连接中"); }, get offline() { return ui("离线"); }, get 'auth-required'() { return ui("待授权"); },
};
export const connectedTargetKey = (target: ConnectedDesktopTarget) => JSON.stringify([target.connectionId, target.desktopId]);
const targetKey = connectedTargetKey;
const desktopTarget = (desktop: ConnectedDesktopDescriptor): ConnectedDesktopTarget => ({ connectionId: desktop.connectionId, desktopId: desktop.id });
const sourceLabel = (connection?: DesktopConnectionDescriptor) => !connection ? ui("连接不可用") : connection.kind === 'cloud' ? ui("云端") : connection.name.trim() || ui("我的电脑");
const connectionName = (connection: DesktopConnectionDescriptor) => connection.name.trim() || (connection.kind === 'cloud' ? ui("云端") : ui("我的电脑"));
const isCurrent = (desktop: ConnectedDesktopDescriptor, target?: ConnectedDesktopTarget | null) => desktop.connectionId === target?.connectionId && desktop.id === target.desktopId;

/** Lock before the first render so repeated presses cannot start duplicate work. */
function usePanelAction() {
  useHostLocale();
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState('');
  const lock = useRef<string | null>(null);
  const generation = useRef(0);
  useEffect(() => () => { generation.current += 1; }, []);
  const run = async (key: string, action: Action, fallback: string) => {
    if (lock.current !== null) return false;
    const version = generation.current;
    lock.current = key; setPending(key); setError('');
    try { await action(); return version === generation.current; }
    catch (cause) { if (version === generation.current) setError(errorMessage(cause, fallback)); return false; }
    finally { if (version === generation.current) { lock.current = null; setPending(null); } }
  };
  return { pending, error, run };
}

function ConnectionStatus({ connection }: { connection?: DesktopConnectionDescriptor }) {
  useHostLocale();
  const status = connection?.status ?? 'offline';
  if (status === 'online' && connection?.kind === 'remote' && connection.transport) {
    const direct = connection.transport === 'direct';
    return <StatusBadge tone={direct ? 'success' : 'neutral'} title={direct ? ui("工作台和对话请求优先直连；预览内容继续通过中继。") : connection.transport === 'connecting' ? ui("正在尝试直连，当前连接可继续使用。") : ui("当前通过中继连接，网络允许时自动尝试直连。")}>{direct ? ui("已直连") : ui("中继连接")}</StatusBadge>;
  }
  return <StatusBadge dot live={status === 'connecting'} tone={status === 'online' ? 'success' : status === 'connecting' ? 'accent' : status === 'auth-required' ? 'warning' : 'neutral'}>{statusText[status]}</StatusBadge>;
}

function ConnectionIcon({ connection }: { connection?: DesktopConnectionDescriptor }) {
  useHostLocale();
  return <span className="ui-tile" data-tone="neutral" aria-hidden="true">{connection?.kind === 'cloud' ? <Cloud size={16} /> : <Monitor size={16} />}</span>;
}

/** Flat picker; it deliberately has no connection/Space navigation hierarchy. */
export function ConnectedDesktopPanel({ embedded = false, connections, desktops, selected, desktopSubtitles, savedDesktops, visibleDesktops, loading, error, onSelect, onManageConnections, onCreateDesktop, onRetry }: ConnectedDesktopPanelProps) {
  useHostLocale();
  const action = usePanelAction();
  const byId = new Map(connections.map(connection => [connection.id, connection]));
  const saved = new Set(savedDesktops?.map(targetKey));
  const visible = visibleDesktops === undefined ? null : new Set(visibleDesktops.map(targetKey));
  const rows = desktops.filter(desktop => !visible || visible.has(targetKey(desktopTarget(desktop))));
  const failed = connections.some(connection => connection.status === 'offline' || connection.status === 'auth-required' || Boolean(connection.error));
  const connecting = loading || connections.some(connection => connection.status === 'connecting');
  const failure = action.error || error;
  const singleLocalOnline = connections.length === 1 && connections[0]?.kind === 'local' && connections[0].status === 'online' && !connections[0].error;
  const content = <>
    {rows.length > 0 ? <ul className="connected-desktops-list">{rows.map(desktop => {
      const connection = byId.get(desktop.connectionId);
      const target = desktopTarget(desktop);
      const key = targetKey(target);
      const current = isCurrent(desktop, selected);
      const readableOffline = (connection?.status === 'offline' || connection?.status === 'connecting')
        && selected?.connectionId === desktop.connectionId && saved.has(key);
      const available = connection?.status === 'online' || readableOffline;
      const name = connection ? connectionName(connection) : sourceLabel();
      const subtitle = !singleLocalOnline || readableOffline
        ? `${sourceLabel(connection)}${readableOffline ? ` · ${ui('可离线查看')}` : ''}`
        : desktopSubtitles?.get(key);
      return <li key={key}><Button variant="ghost" className={`connected-desktop-row${current ? ' is-current' : ''}`}
        aria-label={`${ui("{p0}，{p1}，{p2}", { p0: displayDesktopName(desktop.name), p1: name, p2: statusText[connection?.status ?? 'offline'] })}${current ? ui("，当前桌面") : ''}`}
        aria-current={current ? 'page' : undefined} disabled={!available || action.pending !== null}
          onClick={() => { void action.run(key, () => onSelect(target), ui("没能打开这张桌面")); }}>
        <DesktopMonogram desktop={desktop} />
        <span className="connected-desktop-copy"><strong>{displayDesktopName(desktop.name)}</strong>{subtitle && <small>{subtitle}</small>}</span>
        <span className="connected-desktop-end">{action.pending === key ? <LoaderCircle size={16} aria-label={ui("正在切换桌面")} className="animate-spin" /> : current ? <Check size={16} aria-hidden="true" /> : null}{connection?.status !== 'online' && <ConnectionStatus connection={connection} />}</span>
      </Button></li>;
    })}</ul> : <PanelEmpty icon={<Monitor size={22} />} title={connecting ? ui("正在读取桌面") : failure ? ui("没能读取桌面") : failed ? ui("桌面暂时不可用") : desktops.length ? ui("还没有显示的桌面") : connections.length ? ui("还没有桌面") : ui("还没有连接")}
      body={connecting ? ui("连接就绪后，桌面会显示在这里。") : failure || failed ? ui("可以重试，或到管理连接中检查连接。") : desktops.length ? ui("到管理连接中勾选想在这里看到的桌面。") : connections.length ? ui("在当前连接中新建一张桌面，开始使用。") : ui("添加连接后，就能在这里选择桌面。")} />}
    {connecting && rows.length > 0 && <p className="connected-desktop-feedback" role="status"><LoaderCircle size={15} className="animate-spin" />{ui.rich("正在刷新桌面…")}</p>}
    {failure && <p className="connected-desktop-feedback" role="alert">{failure}</p>}
    {(failed && rows.length > 0 || (embedded && onRetry && (failure || failed))) && <div className="connected-desktop-offline-bar">
      {failed && rows.length > 0 && <p className="connected-desktop-help">{ui.rich("部分连接暂时不可用，其他在线桌面仍可打开。到管理连接中重新连接或授权。")}</p>}
      {embedded && onRetry && (failure || failed) && <Button type="button" size="sm" variant="secondary" className="shrink-0" disabled={action.pending !== null} onClick={() => { void action.run('retry', onRetry, ui("没能重新读取桌面")); }}><RefreshCw size={14} aria-hidden="true" />{ui.rich("重试")}</Button>}
    </div>}
  </>;
  return <section className={`connected-desktops${embedded ? ' is-embedded' : ''}`} aria-label={ui("桌面列表")} aria-busy={Boolean(loading || action.pending)}>
    {embedded ? content : <div className="connected-desktops-scroll overflow-auto">{content}</div>}
    {!embedded && <div className="connected-desktop-actions ui-separated-top">
      {onCreateDesktop && <Button className="desktop-action-row is-create" size="sm" variant="ghost" onClick={onCreateDesktop}><Plus size={15} aria-hidden="true" />{ui.rich("新建桌面")}</Button>}
      {onRetry && (failure || failed) && <Button size="sm" variant="ghost" disabled={action.pending !== null} onClick={() => { void action.run('retry', onRetry, ui("没能重新读取桌面")); }}><RefreshCw size={15} aria-hidden="true" />{ui.rich("重试")}</Button>}
      <Button className="desktop-action-row" size="sm" variant="ghost" onClick={onManageConnections}><Settings2 size={15} aria-hidden="true" />{ui.rich("管理连接")}</Button>
    </div>}
  </section>;
}

export const ConnectedDesktopList = ConnectedDesktopPanel;

export interface ConnectedDesktopManagerProps {
  /** The containing desktop menu already renders its compact header. */
  embedded?: boolean;
  /** First connection can enter an unchanged initial selection. */
  allowUnchanged?: boolean;
  saveLabel?: string;
  connections: readonly DesktopConnectionDescriptor[];
  desktops: readonly ConnectedDesktopDescriptor[];
  visibleDesktops: readonly ConnectedDesktopTarget[];
  loading?: boolean;
  error?: string;
  onSaveVisibleDesktops: (targets: ConnectedDesktopTarget[]) => void | Promise<void>;
  onReconnect: (connectionId: string) => void | Promise<void>;
  onAuthorize: (connectionId: string) => void | Promise<void>;
  onAddConnection: () => void;
  /** Explicit creation in an online connection whose desktop read is confirmed empty. */
  onCreateDesktop?: (connectionId: string) => void | Promise<void>;
  onBack: () => void;
  onCancel: () => void;
}

/** Checkbox changes stay local until Save; Cancel/Back do not mutate preferences.
 * Mount a new manager for each editing session. Its owner handles one-layer Esc. */
export function ConnectedDesktopManager({ embedded = false, allowUnchanged = false, saveLabel = ui("保存显示设置"), connections, desktops, visibleDesktops, loading, error, onSaveVisibleDesktops, onReconnect, onAuthorize, onAddConnection, onCreateDesktop, onBack, onCancel }: ConnectedDesktopManagerProps) {
  useHostLocale();
  const action = usePanelAction();
  const titleId = useId();
  const [edits, setEdits] = useState<Map<string, { target: ConnectedDesktopTarget; visible: boolean }>>(() => new Map());
  const saved = new Map(visibleDesktops.map(target => [targetKey(target), target]));
  const draft = new Map(saved);
  for (const [key, edit] of edits) { if (edit.visible) draft.set(key, edit.target); else draft.delete(key); }
  const dirty = saved.size !== draft.size || [...saved.keys()].some(key => !draft.has(key));
  const byId = new Map(connections.map(connection => [connection.id, connection]));
  const body = <>
    <div className="connected-desktop-connections" aria-label={ui("已添加的连接")}>
      {connections.map(connection => {
        const hasDesktops = desktops.some(desktop => desktop.connectionId === connection.id);
        const needsRepair = connection.status !== 'online' || Boolean(connection.error);
        return <div className="connected-desktop-connection" key={connection.id}>
          <div className="connected-desktop-connection-summary"><ConnectionIcon connection={connection} /><span className="connected-desktop-copy"><strong>{connectionName(connection)}</strong>{connection.kind === 'cloud' && connectionName(connection) !== ui("云端") && <small>{ui("云端")}</small>}</span><ConnectionStatus connection={connection} /></div>
          {connection.error && <p className="connected-desktop-feedback" role="alert">{connection.error}</p>}
          {!hasDesktops && <p className="connected-desktop-help">{loading ? ui("正在读取这个连接的桌面…") : connection.status === 'online' && !connection.error ? ui("这个连接中还没有桌面。") : ui("连接恢复后再读取桌面。")}</p>}
          {(needsRepair || (!hasDesktops && onCreateDesktop && !loading && connection.status === 'online' && !connection.error)) && <div className="connected-desktop-connection-action">
            {needsRepair && <Button size="sm" variant="secondary" disabled={action.pending !== null || connection.status === 'connecting'} onClick={() => { void action.run(connection.id, () => connection.status === 'auth-required' ? onAuthorize(connection.id) : onReconnect(connection.id), ui("没能连接，请重试")); }}>
              {action.pending === connection.id || connection.status === 'connecting' ? <LoaderCircle size={15} className="animate-spin" /> : <RefreshCw size={14} aria-hidden="true" />}{connection.status === 'auth-required' ? ui("授权连接") : connection.status === 'connecting' ? ui("正在连接…") : connection.status === 'online' ? ui("重新读取") : ui("重新连接")}
            </Button>}
            {!hasDesktops && onCreateDesktop && !loading && connection.status === 'online' && !connection.error && <Button size="sm" variant="secondary" aria-label={ui("在{p0}创建桌面", { p0: connectionName(connection) })} disabled={action.pending !== null}
              onClick={() => { void action.run(`create:${connection.id}`, () => onCreateDesktop(connection.id), ui("没能创建桌面，请重试")); }}>{ui.rich("{p0}创建桌面", { p0: action.pending === `create:${connection.id}` ? <LoaderCircle size={15} className="animate-spin" /> : <Plus size={14} aria-hidden="true" /> })}</Button>}
          </div>}
        </div>;
      })}
      {window.workaOwner?.remoteConnectionsEnabled !== false && <Button size="sm" variant="secondary" className="connected-desktop-add" onClick={onAddConnection}><Plus size={15} aria-hidden="true" />{ui.rich("添加连接")}</Button>}
    </div>
    <section className="connected-desktop-visibility" aria-label={ui("显示的桌面")}>
      <h3>{ui.rich("在列表中显示")}</h3>
      {desktops.length > 0 ? <div className="connected-desktop-visibility-list">{desktops.map(desktop => {
        const target = desktopTarget(desktop);
        const key = targetKey(target);
        const connection = byId.get(desktop.connectionId);
        return <Label key={key} className="connected-desktop-checkbox"><Checkbox checked={draft.has(key)} disabled={action.pending === 'save'}
          onCheckedChange={(checked) => ((visible) => setEdits((previous) => new Map(previous).set(key, { target, visible })))(checked === true)} />
          <span className="connected-desktop-checkbox-content"><span className="connected-desktop-copy"><strong>{displayDesktopName(desktop.name)}</strong>{(connections.length > 1 || connection?.kind === 'cloud') && <small>{sourceLabel(connection)}{connection?.kind === 'cloud' && connection.name.trim() && connection.name.trim() !== ui("云端") ? ` · ${connectionName(connection)}` : ''}</small>}</span></span>
        </Label>;
      })}</div> : <p className="connected-desktop-help">{loading ? ui("正在读取可显示的桌面…") : connections.length ? ui("连接就绪并有桌面后，可在这里选择。") : ui("先添加一个连接，再选择要显示的桌面。")}</p>}
      {desktops.length > 0 && draft.size === 0 && <p className="connected-desktop-help">{ui.rich("保存后列表将不显示桌面，随时可以回来重新勾选。")}</p>}
    </section>
    {loading && <p className="connected-desktop-feedback" role="status"><LoaderCircle size={15} className="animate-spin" />{ui.rich("正在读取连接…")}</p>}
    {(action.error || error) && <p className="connected-desktop-feedback" role="alert">{action.error || error}</p>}
  </>;
  return <section className={`connected-desktops connected-desktop-manager${embedded ? ' is-embedded' : ''}`} aria-labelledby={ embedded ? undefined : titleId } aria-label={ embedded ? ui("管理连接") : undefined }>
    {!embedded && <header className="connected-desktop-header">
      <button type="button" className="icon-button" aria-label={ui("返回桌面列表")} onClick={onBack}><ArrowLeft size={16} /></button>
      <h2 id={titleId}>{ui.rich("管理连接")}</h2>
      <button type="button" className="icon-button" aria-label={ui("取消管理连接")} onClick={onCancel}><X size={16} /></button>
    </header>}
    {embedded ? <div className="connected-desktop-manager-body">{body}</div> : <div className="connected-desktops-scroll connected-desktop-manager-scroll overflow-auto">{body}</div>}
    <div className="connected-desktop-actions ui-separated-top">
      <Button size="sm" variant="ghost" onClick={onCancel}>{ui.rich("取消")}</Button>
      <Button size="sm" variant="default" disabled={!dirty && !allowUnchanged || action.pending !== null} onClick={() => { void action.run('save', () => onSaveVisibleDesktops([...draft.values()]), ui("没能保存显示设置")); }}>{action.pending === 'save' ? <LoaderCircle size={15} className="animate-spin" /> : <Check size={15} aria-hidden="true" />}{saveLabel}</Button>
    </div>
  </section>;
}

export interface FirstConnectionWizardProps {
  /** Existing local bootstrap counts, even while its initial read is pending. */
  hasCurrentBackend: boolean;
  onCreateCloud: Action;
  onConnectLocal: Action;
  onUseThisComputer?: Action;
  /** The owner cancels any outstanding connection attempt; no local fake success. */
  onCancel: () => void;
  onBack?: () => void;
  activity?: { kind: 'local' | 'cloud' | 'remote'; message?: string } | null;
  error?: string;
}

/** First-run choices only when genuinely no backend exists. Promise completion
 * never marks a connection online; that requires fresh caller-supplied state.
 * One decision per screen: pick where Worka runs. The pending choice keeps its
 * card and swaps its icon for a spinner; Cancel appears only while waiting. */
export function FirstConnectionWizard({ hasCurrentBackend, onCreateCloud, onConnectLocal, onUseThisComputer, onCancel, onBack, activity, error }: FirstConnectionWizardProps) {
  useHostLocale();
  const titleId = useId();
  const container = useRef<HTMLElement>(null);
  useEffect(() => { if (!hasCurrentBackend) container.current?.focus({ preventScroll: true }); }, [hasCurrentBackend]);
  if (hasCurrentBackend) return null;
  return <section ref={container} tabIndex={-1} className="connected-desktops connected-desktop-wizard" aria-labelledby={titleId}>
    {onBack && <Button size="sm" variant="ghost" className="connected-desktop-back" aria-label={ui("返回")} onClick={onBack}><ArrowLeft size={16} /></Button>}
    <header className="connected-desktop-welcome"><span className="connected-desktop-mark"><WorkaMark size={44} /></span><h2 id={titleId}>{ui.rich("开始使用 Worka")}</h2></header>
    <ConnectionChoices onCreateCloud={onCreateCloud} onConnectLocal={onConnectLocal} onUseThisComputer={onUseThisComputer} onCancel={onCancel} activity={activity} error={error} />
  </section>;
}

export interface ConnectionChoicesProps {
  onCreateCloud: Action;
  onConnectLocal: Action;
  onUseThisComputer?: Action;
  onCancel: () => void;
  activity?: { kind: 'local' | 'cloud' | 'remote'; message?: string } | null;
  error?: string;
}
/** Where Worka runs: cloud or a computer. Shared by the first-run welcome and
 * "add connection". The pending choice keeps its card with a spinner and Cancel
 * appears only while waiting; failures show inline with both choices usable. */
export function ConnectionChoices({ onCreateCloud, onConnectLocal, onUseThisComputer, onCancel, activity, error }: ConnectionChoicesProps) {
  useHostLocale();
  const action = usePanelAction();
  const pending = activity?.kind ?? action.pending;
  const failure = action.error || error;
  const choice = (kind: 'cloud' | 'local' | 'this-computer', run: Action, fallback: string, title: string, hint: string, icon: ReactNode) => <Button variant="secondary" className="connected-desktop-choice" data-pending={pending === kind || undefined} disabled={Boolean(pending) && pending !== kind} onClick={() => { void action.run(kind, run, fallback); }}>
    <span className="ui-tile" data-tone={kind === 'local' ? 'neutral' : undefined} aria-hidden="true">{pending === kind ? <LoaderCircle size={16} className="animate-spin" /> : icon}</span>
    <span className="connected-desktop-copy"><strong>{title}</strong><small>{hint}</small></span>
  </Button>;
  return <div className="connected-desktop-choices-wrap">
    <div className="connected-desktop-choices">
      {onUseThisComputer && choice('this-computer', onUseThisComputer, ui('连接没有完成，请重试'), ui('使用这台电脑'), ui('桌面内容保存在这台电脑上'), <Monitor size={18} />)}
      {window.workaOwner?.cloudEnabled !== false && choice('cloud', onCreateCloud, ui("没能创建云桌面，请重试"), ui("使用云端"), ui("登录账号后打开云桌面"), <Cloud size={18} />)}
      {window.workaOwner?.remoteConnectionsEnabled !== false && choice('local', onConnectLocal, ui("没能连接我的电脑，请重试"), ui("连接其他电脑"), ui("打开连接链接，并在那台电脑批准"), <Monitor size={18} />)}
    </div>
    {(pending || failure) && <div className="connected-desktop-state" aria-live="polite">
      {pending ? <p role="status"><LoaderCircle size={15} className="animate-spin" /><span>{activity?.message || (pending === 'cloud' ? ui("正在准备云桌面…") : ui("正在连接我的电脑…"))}</span><Button size="sm" variant="ghost" aria-label={ui("取消连接")} onClick={onCancel}>{ui.rich("取消")}</Button></p>
        : failure ? <p role="alert">{failure}</p> : null}
    </div>}
  </div>;
}

export interface NewDesktopLocationSelectorProps {
  connections: readonly DesktopConnectionDescriptor[];
  currentConnectionId?: string | null;
  /** Undefined means the current connection; never defaults to another backend. */
  value?: string | null;
  onChange: (connectionId: string) => void;
  isDisabled?: boolean;
  onManageConnections?: () => void;
}

/** Controlled location choice for the existing new-desktop form. The submitter
 * must use value === undefined ? currentConnectionId : value, then check that connection. */
export function NewDesktopLocationSelector({ connections, currentConnectionId, value, onChange, isDisabled, onManageConnections }: NewDesktopLocationSelectorProps) {
  useHostLocale();
  const selectedId = value === undefined ? currentConnectionId : value;
  const selected = connections.find(connection => connection.id === selectedId);
  const helpId = useId();
  const [changeLocation, setChangeLocation] = useState(false);
  // One online place to create it is no choice at all: do not ask.
  if (connections.length <= 1 && selected?.status === 'online') return null;
  const help = !selected ? ui("请选择一个在线连接，新桌面会在所选位置创建。") : selected.status !== 'online' ? ui("这个连接暂时不可用。重新连接，或明确选择另一个位置。") : ui("位置：{p0}", { p0: selected.id === 'local' ? ui('这台电脑') : connectionName(selected) });
  if (selected?.status === 'online' && !changeLocation) return <div className="connected-desktop-location is-summary"><p className="connected-desktop-help min-w-0 break-words">{help}</p><Button type="button" size="sm" variant="ghost" className="shrink-0" disabled={isDisabled} onClick={() => setChangeLocation(true)}>{ui('更改位置')}</Button></div>;
  return <div className="connected-desktop-location">
    <Select aria-describedby={helpId} value={selected?.id ?? undefined} disabled={isDisabled || !connections.length} onValueChange={(next) => { if (typeof next === 'string') onChange(next); }}>
      <Label>{ui.rich("新桌面的位置")}</Label><SelectTrigger aria-label={ui("新桌面的位置")}><SelectValue placeholder={ui("选择连接")} /></SelectTrigger>
      <SelectContent><span>{connections.map((connection) => <SelectItem key={connection.id} value={connection.id} textValue={`${connectionName(connection)} · ${sourceLabel(connection)}`} disabled={connection.status !== 'online'}><span className="connected-desktop-location-option"><strong>{connectionName(connection)}</strong><small>{sourceLabel(connection)} · {statusText[connection.status]}</small></span></SelectItem>)}</span></SelectContent>
    </Select>
    <p id={helpId} className="connected-desktop-help">{help}</p>
    {onManageConnections && (!selected || selected.status !== 'online') && <Button type="button" size="sm" variant="ghost" onClick={onManageConnections}>{ui.rich("管理连接")}</Button>}
  </div>;
}

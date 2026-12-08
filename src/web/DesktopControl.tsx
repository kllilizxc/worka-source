import { Button, Label, ScrollArea, Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@realiz3r/worka-ui';
import { useHostLocale, useHostMessages } from './locales';
import { ui } from './ui-copy';
import { lazy, Suspense, useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { CircleAlert, Cpu, LoaderCircle, X } from 'lucide-react';
import type { AgentStatus } from './desktop-api';
import type { ModelSettingsStatus } from '../model-settings-contract';
import { useWorkbenchClient } from './connection-context';
import { desktopProviderConnected, finishDesktopModelRequest, localDesktopBridge, onDesktopModelRequest, readModelSettings } from './desktop-api';
import { useEscapeBack, escapeLayer } from './use-escape-back';
import { ProfileTile } from './ProfileTile';
import { WorkaMark } from './WorkaMark';
import { SuperAgentIllustration } from './SuperAgentIllustration';
import { ModelProviderMark, ModelSetupIntro, ModelSetupLoading, modelSetupMessages } from './ModelSetupLoading';
import { modelSetupPhase, readModelSetup, type ModelSetupOperation } from './desktop-model-setup';

const OfficialModelSettings = lazy(() => import('./OfficialModelSettings').then(module => ({ default: module.OfficialModelSettings })));

const knownProviders = [
  { id: 'official', name: 'API Key', get hint() { return ui('订阅 / API Key'); } },
  { id: 'relay-codex', name: 'Codex', get hint() { return ui('官方客户端 · 需订阅'); } },
  { id: 'relay-claude', name: 'Claude', get hint() { return ui('官方客户端 · 需订阅'); } },
] as const;
const loginLinks: Record<string, string> = { 'relay-codex': 'https://developers.openai.com/codex/auth/', 'relay-claude': 'https://code.claude.com/docs/en/setup' };
const pluginSettingsSections: Record<string, { section: string; name: string }> = {
  'antigravity-acp': { section: 'antigravity-acp', name: 'Antigravity' },
};

function isConnected(state: ModelSettingsStatus | undefined, provider: string) {
  return modelOptions(state, provider).length > 0 && (provider === 'official' || Boolean(state && desktopProviderConnected(state, provider)));
}
function modelOptions(state: ModelSettingsStatus | undefined, provider: string) {
  return (state?.catalog.groups ?? []).filter(group => provider === 'official'
    ? !['relay-codex', 'relay-claude'].includes(group.id) && !Object.hasOwn(state?.providers ?? {}, group.id)
      && (group.id !== 'deepseek-official' || state?.deepseek)
    : group.id === provider).flatMap(group => group.models.map(model => ({
      key: provider === 'official' ? JSON.stringify([group.id, model.id]) : model.id,
      provider: group.id, model, label: provider === 'official' ? `${group.name} · ${model.name}` : model.name,
    })));
}
function preferredProvider(state: ModelSettingsStatus) {
  if (state.modelSelected) return ['relay-codex', 'relay-claude'].includes(state.defaultModel.provider)
    || Object.hasOwn(state.providers, state.defaultModel.provider) ? state.defaultModel.provider : 'official';
  return knownProviders.find(item => item.id !== 'official' && desktopProviderConnected(state, item.id))?.id ?? 'official';
}
function preferredModel(state: ModelSettingsStatus | undefined, provider: string) {
  if (!state) return '';
  const options = modelOptions(state, provider);
  return options.find(item => state.modelSelected && item.provider === state.defaultModel.provider && item.model.id === state.defaultModel.model)?.key ?? options[0]?.key ?? '';
}
function modelSummary(state: ModelSettingsStatus) {
  if (!state.modelSelected) return ui('尚未选择');
  const { provider, model } = state.defaultModel;
  return modelOptions(state, provider).find(item => item.provider === provider && item.model.id === model)?.model.name ?? model;
}

/** One connection flow for first use and settings; extra providers come from the host. */
export function DesktopControl({ onReturnFocus, openModelSettingsRequest, openProviderPickerRequest, onModelSettingsClosed, menuOpen, hideTrigger }: { onReturnFocus?(): void; openModelSettingsRequest?: number; openProviderPickerRequest?: number; onModelSettingsClosed?(): void; menuOpen?: boolean; hideTrigger?: boolean }) {
  useHostLocale();
  const m = useHostMessages(modelSetupMessages);
  const client = useWorkbenchClient();
  const bridge = localDesktopBridge(client);
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId(), modelSelectId = useId(), effortSelectId = useId();
  const [open, setOpen] = useState(false);
  const [invited, setInvited] = useState(false);
  const [operation, setOperation] = useState<ModelSetupOperation>();
  const active = useRef(false), generation = useRef(0), view = useRef(0);
  const providerRef = useRef('');
  const busy = operation !== undefined;
  const preparing = operation === 'loading' || operation === 'installing';
  const [state, setState] = useState<ModelSettingsStatus>();
  const [agents, setAgents] = useState<Record<string, AgentStatus>>();
  const [progress, setProgress] = useState<Record<string, number>>({});
  const [confirming, setConfirming] = useState('');
  const [provider, setProvider] = useState(''), [model, setModel] = useState(''), [effort, setEffort] = useState('');
  const [error, setError] = useState(''), [notice, setNotice] = useState('');
  const [readFailed, setReadFailed] = useState(false);
  const [settingsPanel, setSettingsPanel] = useState<{ section: string; title: string; subtitle: string } | null>(null);
  const officialOpen = settingsPanel !== null;
  const openOfficialSettings = () => setSettingsPanel({ section: 'models', title: 'API Key', subtitle: ui('连接订阅或 API 服务，随时回来调整') });
  const openPluginSettings = (section: string, title: string) => setSettingsPanel({ section, title, subtitle: ui('在插件设置中完成连接登录，随时回来调整') });
  const [summary, setSummary] = useState<{ text: string; missing: boolean }>();
  const resumedError = useRef('');
  useEffect(() => {
    providerRef.current = '';
    setProvider(''); setState(undefined); setAgents(undefined); setProgress({}); setOperation(undefined);
    setReadFailed(false); setError(''); setNotice(''); setSummary(undefined);
    return () => { generation.current++; active.current = false; };
  }, [client]);
  useEffect(() => {
    if (!menuOpen) return;
    let current = true;
    void readModelSettings(client).then(next => { if (current) setSummary({ text: modelSummary(next), missing: !next.modelSelected }); }, () => {});
    return () => { current = false; };
  }, [menuOpen, client]);

  function prefill(next: ModelSettingsStatus | undefined, providerId: string) {
    const saved = modelOptions(next, providerId).find(item => next?.modelSelected
      && item.provider === next.defaultModel.provider && item.model.id === next.defaultModel.model);
    setModel(preferredModel(next, providerId));
    setEffort(saved ? next?.defaultModel.reasoningEffort ?? '' : '');
  }
  async function refresh(current: () => boolean) {
    try {
      // Keep installed state even if discovery fails, so retry does not download again.
      const agentList: AgentStatus[] = await readModelSetup(bridge?.call('agents.list') ?? Promise.resolve([]), m.timeout);
      if (!current()) return;
      setAgents(Object.fromEntries(agentList.map(item => [item.provider, item])));
      const next = await readModelSetup(readModelSettings(client), m.timeout);
      if (!current()) return;
      setState(next); setReadFailed(false);
      setSummary({ text: modelSummary(next), missing: !next.modelSelected });
      const id = providerRef.current;
      if (!id) choose(preferredProvider(next), next);
      else if (!model || !modelOptions(next, id).some(item => item.key === model)) prefill(next, id);
      return next;
    } catch (cause) { if (current()) setReadFailed(true); throw cause; }
  }
  async function act(kind: ModelSetupOperation, action: (current: () => boolean) => Promise<unknown>) {
    if (active.current) return;
    active.current = true;
    const ticket = ++generation.current;
    const current = () => generation.current === ticket;
    setOperation(kind); setError(''); setNotice('');
    try { await action(current); }
    catch (cause) { if (current()) setError(cause instanceof Error ? cause.message : ui('操作失败')); }
    finally { if (current()) { active.current = false; setOperation(undefined); } }
  }
  function choose(next: string, status = state) {
    providerRef.current = next; setProvider(next); prefill(status, next);
    setNotice(''); setError(''); setConfirming('');
  }
  function close() {
    view.current++;
    dialog.current?.close(); setOpen(false); setInvited(false); setConfirming('');
    finishDesktopModelRequest(false);
    onModelSettingsClosed?.(); onReturnFocus?.();
  }
  function back() { if (confirming) setConfirming(''); else close(); }
  useEscapeBack(open, escapeLayer.confirmation, back, dialog, () => { setSettingsPanel(null); close(); });
  useEffect(() => {
    if (openModelSettingsRequest) {
      setOpen(true);
      if (bridge) setSettingsPanel(null);
      else openOfficialSettings();
    }
  }, [openModelSettingsRequest, bridge]);
  useEffect(() => {
    if (openProviderPickerRequest) { setOpen(true); setSettingsPanel(null); }
  }, [openProviderPickerRequest]);
  useEffect(() => {
    return onDesktopModelRequest(() => { setInvited(true); setSettingsPanel(null); setOpen(true); });
  }, [client]);
  useEffect(() => {
    if (!bridge) return;
    let live = true;
    const unsubscribe = bridge.onSettings?.(() => setOpen(true));
    const unsubscribeProgress = bridge.onAgentProgress?.(event => setProgress(current => ({ ...current, [event.provider]: event.percent })));
    void bridge.call?.('agents.resume')?.then((resume: { provider?: string; error?: string } | undefined) => {
      if (!live || typeof resume?.provider !== 'string') return;
      providerRef.current = resume.provider; setProvider(resume.provider);
      resumedError.current = resume.error ?? ''; setOpen(true);
    }).catch(() => {});
    return () => { live = false; unsubscribe?.(); unsubscribeProgress?.(); };
  }, [bridge]);
  useEffect(() => {
    if (open && !officialOpen) {
      dialog.current?.showModal(); dialog.current?.focus();
      void act('loading', async current => {
        await refresh(current);
        if (current() && resumedError.current) { setError(resumedError.current); resumedError.current = ''; }
      });
    } else dialog.current?.close();
  }, [open, officialOpen, client]);
  const extraProviders = new Map(Object.values(agents ?? {}).map(agent => [agent.provider, agent.name]));
  for (const id of Object.keys(state?.providers ?? {})) {
    if (!extraProviders.has(id)) extraProviders.set(id, state?.catalog.groups.find(group => group.id === id)?.name ?? state?.catalog.failures?.find(group => group.id === id)?.name ?? pluginSettingsSections[id]?.name ?? id);
  }
  const providers = [...knownProviders, ...Array.from(extraProviders).filter(([id]) => !knownProviders.some(item => item.id === id)).map(([id, name]) => ({ id, name, hint: ui('接入插件') }))];
  const options = modelOptions(state, provider);
  const selected = options.find(item => item.key === model);
  const selectedModel = selected?.model;
  const agent = agents?.[provider];
  // A catalog can be available before sign-in. Keep its fields independent of authentication.
  const hasModels = options.length > 0 && (!agent || agent.installed);
  const connected = !readFailed && isConnected(state, provider);
  const authenticated = Boolean(state && desktopProviderConnected(state, provider));
  const pluginSettingsSection = agent?.settingsSection ?? (!bridge ? pluginSettingsSections[provider]?.section : undefined);
  const pluginNeedsSettings = Boolean(pluginSettingsSection && (!agent || agent.installed));
  const catalogFailure = state?.catalog.failures?.find(item => item.id === provider);
  const unavailable = !readFailed && state && provider !== 'official' && !options.length && ((authenticated && !pluginNeedsSettings) || Boolean(catalogFailure));
  const providerName = providers.find(item => item.id === provider)?.name ?? '';
  const phase = operation ? modelSetupPhase(operation, progress[provider]) : undefined;
  async function install() {
    await act('installing', async current => {
      setProgress(value => { const next = { ...value }; delete next[provider]; return next; });
      let result: { changed: boolean };
      try { result = await bridge!.call('agents.install', { provider }); }
      finally {
        await bridge!.call('agents.resume').catch(() => undefined);
        if (current()) setProgress(value => { const next = { ...value }; delete next[provider]; return next; });
      }
      if (!current()) return;
      setOperation('loading');
      await refresh(current);
      if (current() && !result.changed) setNotice(agent?.kind === 'plugin' ? ui('已取消安装') : ui('客户端已下载，重启 Worka 后生效'));
    });
  }
  async function save() {
    if (!selected || !connected) return;
    const openedView = view.current;
    await act('saving', async current => {
      const selection = { provider: selected.provider, model: selected.model.id, ...(effort ? { reasoningEffort: effort } : {}) };
      if (bridge) await bridge.call('model.select', selection);
      else await client.rpc('model.settings.update', selection);
      if (!current() || view.current !== openedView) return;
      // The successful write is the receipt; no second catalog wait.
      finishDesktopModelRequest(true);
      setSummary({ text: selected.model.name, missing: false }); close();
    });
  }
  const agentMaintenance = <>
    {agent?.outdated && <Button size="sm" variant="secondary" disabled={busy} onClick={() => void install()}>{ui('重新下载')}</Button>}
    {agent?.installed && confirming !== provider && <Button size="sm" variant="ghost" disabled={busy} onClick={() => setConfirming(provider)}>{agent.kind === 'plugin' ? ui('移除插件') : ui('移除客户端')}</Button>}
    {agent?.installed && confirming === provider && <>
      <Button size="sm" variant="destructive" disabled={busy} onClick={() => void act('removing', async current => {
        const result = await bridge!.call('agents.remove', { provider }) as { changed: boolean };
        if (!current()) return;
        setConfirming(''); setOperation('loading'); await refresh(current);
        if (current()) setNotice(result.changed ? (agent.kind === 'plugin' ? ui('{p0} 插件已移除', { p0: providerName }) : ui('{p0} 客户端已移除', { p0: providerName })) : ui('已取消移除'));
      })}>{operation === 'removing' ? <><LoaderCircle size={16} className="animate-spin" />{m.removing}</> : ui('确认移除')}</Button>
      <Button size="sm" variant="ghost" disabled={busy} onClick={() => setConfirming('')}>{m.cancel}</Button>
    </>}
  </>;
  const unconnectedAction = agent && !agent.installed
    ? <Button size="sm" disabled={busy} onClick={() => void install()}>{agent.kind === 'plugin' ? ui('安装并接入') : ui('下载并接入（约 {p0} MB）', { p0: agent.sizeMB })}</Button>
    : provider === 'official' ? <Button size="sm" disabled={busy} onClick={openOfficialSettings}>{m.configureApiKey}</Button>
    : pluginNeedsSettings && !catalogFailure ? <Button size="sm" disabled={busy} onClick={() => openPluginSettings(pluginSettingsSection!, providerName)}>{ui('连接与登录')}</Button>
    : unavailable ? <>
        <Button size="sm" disabled={busy} onClick={() => void act('loading', refresh)}>{m.retry}</Button>
        {pluginNeedsSettings && <Button size="sm" variant="secondary" disabled={busy} onClick={() => openPluginSettings(pluginSettingsSection!, providerName)}>{ui('插件设置')}</Button>}
      </>
    : <Button size="sm" disabled={busy} onClick={() => void act('loading', refresh)}>{m.login}</Button>;
  const reasoningField = hasModels && selectedModel?.reasoning && <div className="desktop-model-field">
    <Label htmlFor={effortSelectId}>{ui('思考强度')}</Label>
    <Select value={effort || '__default'} disabled={busy} onValueChange={value => setEffort(String(value ?? '__default') === '__default' ? '' : String(value))}>
      <SelectTrigger id={effortSelectId} className="desktop-model-trigger desktop-model-select" aria-label={ui('思考强度')}><SelectValue /></SelectTrigger>
      <SelectContent className="desktop-model-popover" container={dialog.current ?? undefined}><span className="desktop-model-list"><SelectItem value="__default" textValue={ui('模型默认')}>{ui('模型默认')}</SelectItem>{selectedModel.reasoning.efforts.map(item => <SelectItem key={item.id} value={item.id} textValue={item.name}>{item.name}</SelectItem>)}</span></SelectContent>
    </Select>
  </div>;
  const maintenance = (reasoningField || connected) && <div className="model-setup-options">
    {reasoningField}
    {connected && <>
      {loginLinks[provider] && <a className="desktop-login-link" href={loginLinks[provider]} target="_blank" rel="noreferrer">{ui('登录说明 ↗')}</a>}
      {agent?.outdated && <p className="desktop-login-copy">{ui('{p0} 客户端有新版本，重新下载后生效。', { p0: agent.name })}</p>}
      <div className="desktop-actions">
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => void act('loading', refresh)}>{ui('重新检测')}</Button>
        {provider === 'official' && <Button size="sm" variant="secondary" disabled={busy} onClick={openOfficialSettings}>{m.configureApiKey}</Button>}
        {pluginNeedsSettings && <Button size="sm" variant="secondary" disabled={busy} onClick={() => openPluginSettings(pluginSettingsSection!, providerName)}>{ui('插件设置')}</Button>}
        {agentMaintenance}
      </div>
    </>}
  </div>;
  return <>
    {!hideTrigger && <ProfileTile icon={<Cpu size={16} />} title={ui('模型')} detail={summary?.text} tone={summary?.missing ? 'warning' : 'accent'} aria-label={summary ? `${ui('模型接入')}：${summary.text}` : ui('模型接入')} onClick={() => setOpen(true)} />}
    {createPortal(<dialog className={`desktop-settings model-setup${invited ? ' is-invitation' : ''}`} ref={dialog} tabIndex={-1} aria-labelledby={titleId} onCancel={event => { event.preventDefault(); back(); }}>
      {invited ? <aside className="model-setup-intro">
        <div className="model-setup-brand"><WorkaMark size={24} /><span>Worka</span></div>
        <SuperAgentIllustration scene="model" active={open && !officialOpen} className="model-setup-welcome-illustration" />
        <div className="model-setup-intro-copy"><h2 id={titleId}>{ui('选个搭档，开始吧')}</h2><p>{m.subtitle}</p></div>
      </aside> : <ModelSetupIntro titleId={titleId} />}
      <div className="model-setup-main">
        <div className="model-setup-close"><button type="button" className="icon-button" aria-label={ui('关闭模型接入')} onClick={close}><X size={18} /></button></div>
        <ScrollArea className="desktop-settings-body">
          <div className="desktop-settings-content">
            <div className="desktop-provider-choices" role="group" aria-label={ui('模型提供方')}>
              {providers.map(item => <Button key={item.id} className={`desktop-provider-choice${provider === item.id ? ' is-selected' : ''}`} aria-label={item.name} aria-pressed={provider === item.id} title={item.hint} variant="secondary" disabled={busy} onClick={() => { if (!active.current) choose(item.id); }}>
                <span className="model-setup-provider-icon"><ModelProviderMark provider={item.id} /></span><span className="desktop-provider-name">{item.name}</span>
              </Button>)}
            </div>
            <div className="model-setup-stage">
              {preparing && phase ? <ModelSetupLoading phase={phase} percent={progress[provider]} providerName={providerName} /> : readFailed ? <div className="model-setup-empty">
                <strong><CircleAlert size={18} />{m.failed}</strong>
                <div className="desktop-actions"><Button size="sm" disabled={busy} onClick={() => void act('loading', refresh)}>{m.retry}</Button></div>
              </div> : !provider ? <div className="model-setup-empty">
                <div className="desktop-actions"><Button size="sm" disabled={busy} onClick={() => void act('loading', refresh)}>{m.retry}</Button></div>
              </div> : <>
                {!connected && <div className="model-setup-empty">
                  <strong>{agent && !agent.installed ? m.needsDownload : unavailable ? ui('模型暂不可用') : provider === 'official' || !bridge || (pluginNeedsSettings && !catalogFailure) ? ui('连接后即可选择模型') : ui('尚未检测到登录')}</strong>
                  <p className="desktop-login-copy">{agent && !agent.installed ? agent.kind === 'plugin'
                    ? agent.bundledConfig ? ui('{p0} 已自带接入配置，安装后即可选择模型。', { p0: agent.name })
                      : agent.settingsSection && !agent.configProbe ? ui('接入 {p0} 需要下载并安装接入插件；使用需要本机有相应订阅。', { p0: agent.name })
                      : ui('接入 {p0} 需要安装接入插件{p1}。', { p0: agent.name, p1: agent.configProbe ? ui('，并先在 ~/{p0} 完成接入配置', { p0: agent.configProbe }) : '' })
                    : ui('接入 {p0} 需要先下载客户端（约 {p1} MB），只需下载一次；使用需要本机有相应订阅。', { p0: agent.name, p1: agent.sizeMB })
                    : unavailable ? catalogFailure?.message ?? ui('已检测到登录或接入配置，但未取得可用模型。请重新检测；若仍无模型，请更新 Worka 或检查接入插件。')
                    : pluginNeedsSettings ? ui('打开 {p0} 设置完成连接登录，返回后将自动刷新模型列表。', { p0: providerName })
                    : provider === 'official' || !bridge ? ui('在官方界面连接 DeepSeek、Kimi 等模型，支持的订阅和登录方式由提供方决定。')
                    : agent?.kind === 'plugin' ? ui('请先在 ~/{p0} 完成接入配置，再重新检测。', { p0: agent.configProbe })
                    : ui('请先在本机 {p0} 官方客户端完成登录（需要有效的订阅），再重新检测。', { p0: provider === 'relay-codex' ? 'Codex' : 'Claude Code' })}</p>
                  {loginLinks[provider] && <a className="desktop-login-link" href={loginLinks[provider]} target="_blank" rel="noreferrer">{ui('登录说明 ↗')}</a>}
                  {agent?.outdated && <p className="desktop-login-copy">{ui('{p0} 客户端有新版本，重新下载后生效。', { p0: agent.name })}</p>}
                  <div className="desktop-actions">
                    {unconnectedAction}
                    {agent?.installed && agentMaintenance}
                  </div>
                </div>}
                {hasModels && <div className="desktop-model-field">
                  <Label htmlFor={modelSelectId}>{ui('新对话默认模型')}</Label>
                  <Select value={model || undefined} disabled={busy} onValueChange={value => { setModel(String(value ?? '')); setEffort(''); }}>
                    <SelectTrigger id={modelSelectId} className="desktop-model-trigger desktop-model-select" aria-label={ui('新对话默认模型')}><SelectValue placeholder={ui('请选择模型')} /></SelectTrigger>
                    <SelectContent className="desktop-model-popover" container={dialog.current ?? undefined}><span className="desktop-model-list">{options.map(item => <SelectItem key={item.key} value={item.key} textValue={item.label}>{item.label}</SelectItem>)}</span></SelectContent>
                  </Select>
                </div>}
                {(!agent || agent.installed) && maintenance}
              </>}
            </div>
          </div>
        </ScrollArea>
        <div className="model-setup-footer">
          {(notice || error) && <div className={`desktop-feedback${error ? ' is-error' : ''}`} role={error ? 'alert' : 'status'}>{error || notice}</div>}
          <div className="desktop-actions">
            <Button size="sm" variant="ghost" onClick={close}>{busy ? m.close : m.cancel}</Button>
            {operation === 'saving' ? <Button size="sm" disabled><LoaderCircle size={16} className="animate-spin" aria-hidden="true" />{m.saving}</Button>
              : connected && !busy ? <Button size="sm" disabled={!selected} onClick={() => void save()}>{m.select}</Button>
              : null}
          </div>
        </div>
      </div>
    </dialog>, document.body)}
    <Suspense fallback={null}>{settingsPanel && <OfficialModelSettings section={settingsPanel.section} title={settingsPanel.title} subtitle={settingsPanel.subtitle} closeLabel={ui('返回模型选择')} onClose={() => { setSettingsPanel(null); onModelSettingsClosed?.(); }} />}</Suspense>
  </>;
}

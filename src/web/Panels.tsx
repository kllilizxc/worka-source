import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@realiz3r/worka-ui";
import { LoaderCircle } from "lucide-react";
import { Button, Input } from "@realiz3r/worka-ui";
import { NotificationIcon, notificationAppearance } from './NotificationIcon';
import { notificationSourceLabel } from './notification-source';
import { cleanSessionPreview, cleanSessionTitle, normalizeNote } from './view-model';
import { WorkspaceSectionNotice } from './WorkspaceSections';
import { uiLocale } from './ui-copy';
import { useHostLocale } from './locales';
import { groupRecentSessions, recentSessions, sessionTime } from './recent-session-rows';
import { ui } from './ui-copy';
import { useWorkbenchClient, useWorkbenchRpc } from './connection-context';
import type { RpcInput } from './api';
import { validateRpcCall } from '../rpc-methods';
import { noteTileStyle } from './note-palette';
import { noteConversations } from './ConversationBubble';
import type { MarketPage, OfficialListing } from './MarketPanel';
import { lazy, Suspense } from 'react';

import { LibraryItem } from './LibraryItem';
import { escapeLayer, searchEscapeCapture, useEscapeBack } from './use-escape-back';
import { NoteIcon } from '../../sdk/react/src/note-icon';
import {
  RECENT_INFO_NOTIFICATION_WINDOW_MS,
  isSessionInputNotificationKey,
  noticeEnded,
  plainSummary,
} from '../notification-semantics';
import { inboxNotifications, pendingInteractions, interactionDestination } from './PendingInteractions';
import {
  AlertCircle,
  Bell,
  Archive,
  Bot,
  Check,
  ChevronRight,
  CopyPlus,
  FileText,
  Layers3,
  MessageCircle,
  PackageOpen,
  Plus,
  Puzzle,
  RotateCcw,
  Search,
  Store,
  Trash2,
  Upload,
  Sparkles,
  StickyNote,
  LayoutDashboard,
  Smile,
  FolderOpen,
  RefreshCw,
} from 'lucide-react';
import { memo, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { UpdateView } from '../updates/types';
import { updateRows } from '../updates/rows';
import type { MascotPackListing } from '../shared/mascot/pack';
import { refreshMascotPacks } from './mascot-packs';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { type HostInterruptedConversation, type NoteId, type NoteSummary, type NotificationListPage, type NotificationSummary, type SessionInteraction, type SessionSummary } from './api';
import type { FailureCard, RecentDone } from '../run-operations';
import type { ExtractWarning, Skill } from '../skills-library';
import { COMPACT_LAUNCHER_QUERY, useMediaQuery } from './use-media-query';
import { useResourceValue } from './use-resource-value';
import { ExternalAnchor } from './ExternalAnchor';
import { PanelEmpty, PanelHeader, StatusBadge } from './PanelChrome';
import type { ToastTone } from './FeedbackNotice';
import { conversationStateLabel } from './ConversationBubble';
import { readableText, RunTimeline, sinceText, type RunTimelineHandlers } from './RunTimeline';
import { ResourceClientContext } from './runtime-contexts';
import type { ArchiveTarget, ConversationTarget } from './ui-types';
import type { ComponentView } from '@dsh-workbench/runtime/internal';
import { errorMessage, normalizeNotification, relativeTime } from './view-model';

const NOTIFICATION_HISTORY_PAGE_LIMIT = 50;

// ---- Library ----

export type LibraryFilter = 'all' | 'note' | 'stored' | 'template' | 'plugin' | 'market';
/** The store's pages, then the person's own things (已获取) and publishing one of them. */
type LibrarySection = MarketPage | 'mine' | 'publish';
const LIBRARY_SECTION_KEY = 'worka:library-section';
const NOTE_FILTERS = [
  { key: 'all', get label() { return ui("全部"); } },
  { key: 'note', get label() { return ui("桌面上"); } },
  { key: 'stored', get label() { return ui("已收起"); } },
] as const;
type NoteFilter = typeof NOTE_FILTERS[number]['key'];
const WARNING_LABELS: Record<ExtractWarning['kind'], string> = {
  get 'absolute-path'() { return ui("本机路径"); }, get email() { return ui("邮箱地址"); }, get token() { return ui("疑似密钥"); }, get 'sample-data'() { return ui("业务示例数据"); }, get 'generated-manifest'() { return ui("自动生成了模板清单"); },
};

export function firstSentence(text?: string) {
  const value = text?.replace(/\s+/g, ' ').trim();
  if (!value) return undefined;
  return /^(.+?[。！？.!?])(\s|$)/.exec(value)?.[1] ?? value;
}

function matchesQuery(query: string, ...fields: (string | undefined)[]) {
  const terms = query.toLocaleLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return true;
  const haystack = fields.filter(Boolean).join('\n').toLocaleLowerCase();
  return terms.every(term => haystack.includes(term));
}

/** A named entry point opens its own section; the plain library reopens where it was left, and starts in the store. */
function openingSection(filter: LibraryFilter): LibrarySection {
  if (filter === 'market') return 'discover';
  if (filter === 'template' || filter === 'plugin') return 'note';
  if (filter === 'note' || filter === 'stored') return 'mine';
  try {
    const saved = localStorage.getItem(LIBRARY_SECTION_KEY);
    if (saved === 'discover' || saved === 'note' || saved === 'desktop' || saved === 'mascot' || saved === 'mine') return saved;
  } catch { /* Storage unavailable: use the default. */ }
  return 'discover';
}

const MarketPublishPanel = lazy(() => import('./MarketPublishPanel').then(module => ({ default: module.MarketPublishPanel })));

const MarketPanel = lazy(() => import('./MarketPanel').then(module => ({ default: module.MarketPanel })));

export function LibraryPanel({ desktopId, notes: canvasNotes, initialFilter = 'all', initialPublish, onClose, onOpen, onOpenSetup, onRestore, onArchive, onDelete, onToast, onImportDesktop, placementViewport, onCreated }: { placementViewport?: () => { x: number; y: number; width: number; height: number } | undefined; onCreated?: (note: NoteSummary) => void; onImportDesktop?: (source: string, review?: string, path?:string) => void; desktopId?: string; notes: NoteSummary[]; initialFilter?: LibraryFilter; initialPublish?: string; onClose: () => void; onOpen: (id: NoteId) => void; onOpenSetup: (id: NoteId) => void; onRestore: (id: NoteId) => Promise<void>; onArchive: (target: ArchiveTarget) => void; onDelete: (note: NoteSummary) => void; onToast: (message: string, tone?: ToastTone) => void }) {
  useHostLocale();
  const { rpc, transport } = useWorkbenchClient();
  const host = useContext(ResourceClientContext);
  const library = useResourceValue<unknown[]>(host, 'desktop.library', desktopId ? { desktopId } : null);
  const notes = useMemo(() => library.value?.map(normalizeNote) ?? canvasNotes, [library.value, canvasNotes]);
  const skills = useResourceValue<Skill[]>(host, 'skills.list', desktopId ? { desktopId } : null);
  const components = useResourceValue<ComponentView[]>(host, 'component.list', {});
  const [query, setQuery] = useState('');
  const [submitted, setSubmitted] = useState(0);
  const [section, setSection] = useState<LibrarySection>(() => initialPublish ? 'publish' : openingSection(initialFilter));
  const [publishing, setPublishing] = useState<string | undefined>(initialPublish);
  const [packs, setPacks] = useState<MascotPackListing[]>();
  const loadPacks = useCallback(() => rpc('mascot.packs.list', {}).then(rows => setPacks(Array.isArray(rows) ? rows : []), () => setPacks([])), [rpc]);
  const updates = useResourceValue<UpdateView>(host, 'updates.get', {});
  const updateCount = updateRows(updates.value).filter(item => item.kind === 'note' || item.kind === 'mascot').length;
  const [noteFilter, setNoteFilter] = useState<NoteFilter>(initialFilter === 'note' || initialFilter === 'stored' ? initialFilter : 'all');
  const pendingCreations = useRef(new Map<string, RpcInput<'skill.instantiate'> | null>());
  const [busy, setBusy] = useState<string | null>(null);
  const [extracted, setExtracted] = useState<{ title: string; directory: string; warnings: ExtractWarning[] } | null>(null);
  const byId = useMemo(() => new Map(notes.map(note => [note.id, note])), [notes]);
  // Hidden templates (such as the mascot workshop) are for agents to find, not for browsing.
  const list = (skills.value ?? []).filter(skill => !skill.hidden).map(localizedSkill);
  const groups = {
    note: list.filter(skill => skill.source === 'note'),
    stored: notes.filter(note => note.archived && !note.canvasHidden),
    template: list.filter(skill => skill.source === 'template' || skill.source === 'extracted'),
    // A plugin earns a card only when it brings something to use: a bare capability provider has no name or action for a person.
    plugin: list.filter(skill => skill.source === 'plugin' && skill.instantiable),
  };
  const searching = query.trim().length > 0;
  // Installed mascot packs are only listed in 已获取 and in search results.
  const wantsPacks = section === 'mine' || searching;
  useEffect(() => { if (wantsPacks && !packs) void loadPacks(); }, [wantsPacks, packs, loadPacks]);
  const shownSkills = (items: Skill[]) => items.filter(skill => matchesQuery(query, skill.title, skill.skillName, skill.description, ...skill.actions.flatMap(action => [action.name, action.summary])));
  const shownStored = groups.stored.filter(note => matchesQuery(query, note.title, note.summary));
  const shownComponents = (enabled: boolean) => (components.value ?? []).filter(component => component.enabled === enabled && matchesQuery(query, component.title));
  const run = async (key: string, work: () => Promise<void>) => {
    setBusy(key);
    try { await work(); } catch (cause) { onToast(errorMessage(cause), 'warning'); } finally { setBusy(null); }
  };
  const extract = (skill: Skill) => run(`extract:${skill.skillId}`, async () => {
    const result = await rpc('note.extractTemplate', { noteId: skill.noteId! });
    setExtracted({ title: skill.title, directory: result.directory, warnings: result.warnings });
  });
  const instantiate = (skill: Skill) => run(`new:${skill.skillId}`, async () => {
    // Keep the original request and viewport when retrying a lost response.
    const key = 'worka:pending-instantiate:' + JSON.stringify([transport.profileKey, desktopId, skill.skillId]);
    const pending = pendingCreations.current;
    let input = pending.get(key);
    if (input === undefined) {
      try {
        const saved = sessionStorage.getItem(key);
        if (saved) {
          const restored = validateRpcCall('skill.instantiate', JSON.parse(saved), 'user');
          if (restored.requestId && restored.skillId === skill.skillId && restored.desktopId === desktopId) input = restored;
        }
      } catch { /* Private browsing or an invalid saved request: start a new creation. */ }
    }
    if (!input) {
      const viewport = placementViewport?.();
      input = { requestId: crypto.randomUUID(), skillId: skill.skillId, ...(skill.locales ? { name: skill.title } : {}),
        ...(desktopId ? { desktopId } : {}), ...(viewport ? { viewport } : {}) };
    }
    pending.set(key, input);
    const saved = JSON.stringify(input);
    try { sessionStorage.setItem(key, saved); } catch { /* In-memory retry remains available. */ }
    const result = await rpc('skill.instantiate', input);
    if (pending.get(key) === input) {
      pending.set(key, null); // An old storage entry may still exist if cleanup fails.
      try {
        const cached = sessionStorage.getItem(key);
        if (cached && JSON.parse(cached)?.requestId === input.requestId) sessionStorage.removeItem(key);
      } catch { /* The host already committed this request. */ }
    }
    onCreated?.(result.note);
    const id = result.note.id;
    if (!result.activation.ok) { onToast(ui("已创建“{p0}”，但它的界面还没启动，打开后可以重试", { p0: result.note.title }), 'warning'); onOpen(id); }
    else if (result.missingConfig.length) { onToast(ui("已创建“{p0}”，还差几项设置", { p0: result.note.title }), 'info'); onOpenSetup(id); }
    else { onToast(ui("已创建“{p0}”", { p0: result.note.title }), 'success'); onOpen(id); }
  });
  const activeComponents = (components.value ?? []).filter(component => component.enabled).length;
  const storedComponents = (components.value ?? []).length - activeComponents;
  const counts = { all: groups.note.length + groups.stored.length + activeComponents + storedComponents, note: groups.note.length + activeComponents, stored: groups.stored.length + storedComponents };
  const reusable = [...groups.template, ...groups.plugin];
  const changeSection = (next: LibrarySection) => {
    setSection(next); setQuery('');
    if (next !== 'publish' && next !== 'updates') try { localStorage.setItem(LIBRARY_SECTION_KEY, next); } catch { /* Only a convenience. */ }
  };
  const publish = (target: string) => { setPublishing(target); changeSection('publish'); };

  const pill = (label: ReactNode, onClick: () => void, options: { busy?: boolean; disabled?: boolean; ariaLabel?: string; variant?: 'secondary' | 'ghost' } = {}) =>
    <Button className="library-item-action" size="sm" variant={options.variant ?? 'secondary'} aria-label={options.ariaLabel} disabled={options.disabled} onClick={onClick}>{options.busy && <LoaderCircle size={14} className="animate-spin" />}{label}</Button>;
  const skillItem = (skill: Skill) => {
    const note = skill.noteId ? byId.get(skill.noteId) : undefined;
    const icon = skill.icon ?? note?.icon;
    const lastRun = skill.recentRuns[0]?.startedAt;
    const meta = [skill.source === 'extracted' ? ui("我提取的") : undefined, skill.actions.length ? ui("{p0} 个动作", { p0: skill.actions.length }) : undefined, skill.source === 'note' && lastRun ? ui("{p0}运行过", { p0: relativeTime(lastRun) }) : undefined].filter(Boolean).join(' · ');
    const pending = Boolean(busy?.endsWith(skill.skillId));
    const tile = icon ? <NoteIcon icon={icon} size={24} /> : skill.source === 'plugin' ? <Puzzle size={20} /> : skill.source === 'note' ? <Layers3 size={20} /> : <PackageOpen size={20} />;
    const isNote = skill.source === 'note';
    return <LibraryItem key={skill.skillId} className={`is-${skill.source}`} icon={tile} tileStyle={note ? noteTileStyle(note) : undefined} title={skill.title} description={firstSentence(skill.description)} meta={meta || undefined}
      onOpen={skill.noteId ? () => onOpen(skill.noteId!) : undefined} openLabel={ui("查看 {p0}", { p0: skill.title })}
      action={isNote && skill.noteId ? pill(ui("打开"), () => onOpen(skill.noteId!), { ariaLabel: ui("查看 {p0}", { p0: skill.title }) })
        : skill.instantiable ? pill(ui("获取"), () => void instantiate(skill), { busy: busy === `new:${skill.skillId}`, disabled: pending, ariaLabel: ui("从模板新建：{p0}", { p0: skill.title }) }) : undefined}
      badge={skill.source === 'template' || skill.source === 'plugin' ? <StatusBadge tone="accent">{ui("官方")}</StatusBadge> : undefined}
      menu={isNote && note ? [
        { key: 'publish', label: ui("发布到市场"), icon: <Upload size={16} />, disabled: pending, onSelect: () => publish('note:' + note.id) },
        { key: 'archive', label: ui('收起（便笺）'), icon: <Archive size={16} />, disabled: pending, onSelect: () => onArchive({ kind: 'note', noteId: note.id, title: note.title }) },
        { key: 'extract', label: ui("提取为模板"), icon: busy === `extract:${skill.skillId}` ? <LoaderCircle size={16} className="animate-spin" /> : <PackageOpen size={16} />, disabled: pending, onSelect: () => void extract(skill) },
        { key: 'delete', label: ui("删除"), icon: <Trash2 size={16} />, destructive: true, disabled: pending, onSelect: () => onDelete(note) },
      ] : undefined} />;
  };
  const storedItem = (note: NoteSummary) => <LibraryItem key={note.id} muted icon={note.icon ? <NoteIcon icon={note.icon} size={24} /> : note.viewUrl ? <Layers3 size={20} /> : <FileText size={20} />} tileStyle={noteTileStyle(note)}
    title={note.title} description={note.summary} meta={ui.rich("已暂停 · {p0}收起", { p0: relativeTime(note.updatedAt) })}
    onOpen={() => onOpen(note.id)} openLabel={ui("查看 {p0}", { p0: note.title })}
    action={pill(ui("放回桌面"), () => void run(note.id, () => onRestore(note.id)), { busy: busy === note.id, disabled: busy === note.id, ariaLabel: ui("放回桌面：{p0}", { p0: note.title }) })}
    menu={[{ key: 'delete', label: ui("删除"), icon: <Trash2 size={16} />, destructive: true, disabled: busy === note.id, onSelect: () => onDelete(note) }]} />;
  const componentItem = (component: ComponentView) => <LibraryItem key={`component:${component.id}`} muted={!component.enabled} icon={<Puzzle size={20} />} title={component.title}
    meta={component.enabled ? ui('所有桌面') : ui('已暂停 · 所有桌面')}
    action={component.enabled
      ? pill(ui('收起（便笺）'), () => onArchive({ kind: 'workbench-component', componentId: component.id, title: component.title }), { variant: 'ghost', ariaLabel: ui('收起：{p0}', { p0: component.title }) })
      : pill(ui('放回桌面'), () => void run(`component:${component.id}`, async () => {
        await rpc('component.settings', { componentId: component.id, enabled: true });
        onToast(ui('已放回桌面，恢复后续运行'));
      }), { busy: busy === `component:${component.id}`, disabled: busy === `component:${component.id}`, ariaLabel: ui('放回桌面：{p0}', { p0: component.title }) })} />;
  const activeItems = [...shownSkills(groups.note).map(skillItem), ...shownComponents(true).map(componentItem)];
  const storedItems = [...shownStored.map(storedItem), ...shownComponents(false).map(componentItem)];
  const templateItems = shownSkills(reusable).map(skillItem);
  // Built-in templates and plugins are the store's official listings; extracted ones are the person's own.
  const officialSkills = shownSkills(reusable.filter(skill => skill.source !== 'extracted'));
  const officialItems = officialSkills.map(skillItem);
  // The store lists them as data so each gets a detail page; the pitch is the author's own "who it's for" line.
  const officials: OfficialListing[] = officialSkills.map(skill => ({
    id: skill.skillId, title: skill.title, pitch: firstSentence(skill.scenarios) ?? firstSentence(skill.description), description: skill.description,
    ...(skill.icon ? { icon: skill.icon } : {}), kind: skill.source === 'plugin' ? 'plugin' : 'template', actions: skill.actions.map(action => action.name),
    busy: busy === `new:${skill.skillId}`, onGet: () => void instantiate(skill),
  }));
  const extractedItems = shownSkills(reusable.filter(skill => skill.source === 'extracted')).map(skillItem);
  const packItems = (packs ?? []).filter(pack => matchesQuery(query, pack.manifest.name)).map(({ manifest }) => <LibraryItem key={`pack:${manifest.id}`} icon={<Smile size={20} />}
    title={manifest.name} description={[...manifest.bodies, ...manifest.eyes].map(item => item.label).join(' · ')} meta={ui("形象 · {p0}", { p0: manifest.version })}
    menu={[
      { key: 'publish', label: ui("发布到市场"), icon: <Upload size={16} />, onSelect: () => publish('mascot:' + manifest.id) },
      { key: 'remove', label: ui("卸载"), icon: <Trash2 size={16} />, destructive: true, onSelect: () => void run(`pack:${manifest.id}`, async () => {
        await rpc('mascot.packs.remove', { id: manifest.id }); await loadPacks(); void refreshMascotPacks(); onToast(ui("已卸载“{p0}”", { p0: manifest.name }));
      }) },
    ]} />);
  const loadingLocal = (skills.loading && !skills.value) || (library.loading && !library.value) || (components.loading && !components.value);
  const errors = [library.error, skills.error, components.error].filter(Boolean) as string[];
  const skeleton = <div className="library-items" aria-busy="true" role="status" aria-label={ui("正在读取市场")}>{[0, 1, 2].map(index => <div key={index} className="library-item is-skeleton"><i /><span><b /><span /></span></div>)}</div>;
  const group = (key: string, label: string | undefined, items: ReactNode[]) => items.length ? <section key={key} className="library-group" aria-label={label}>
    {label && <h3><span>{label}</span><em>{items.length}</em></h3>}
    <div className="library-items">{items}</div>
  </section> : null;
  const errorRows = errors.map(message => <p key={message} className="panel-status is-error" role="alert"><AlertCircle size={13} />{message}</p>);

  const notesPage = () => {
    const shown = [{ key: 'note', label: ui("桌面上的便笺"), items: activeItems }, { key: 'stored', label: ui("已收起"), items: storedItems }]
      .filter(entry => noteFilter === 'all' || entry.key === noteFilter);
    const empty = shown.every(entry => !entry.items.length);
    return <>
      <header className="library-page-head">
        <div><h2>{ui("已获取")}</h2><p>{ui("你的便笺、模板和形象。在「⋯」里可以发布到市场。")}</p></div>
        {desktopId && <Button size="sm" variant="secondary" onClick={() => publish('desktop:' + desktopId)}><Upload size={15} />{ui("发布这张桌面")}</Button>}
        <div className="library-filters" role="group" aria-label={ui("便笺状态")}>
          {NOTE_FILTERS.map(item => <button key={item.key} aria-pressed={noteFilter === item.key} onClick={() => setNoteFilter(item.key)}>{item.label}<span>{counts[item.key]}</span></button>)}
        </div>
      </header>
      {loadingLocal && skeleton}
      {errorRows}
      {shown.map(entry => group(entry.key, noteFilter === 'all' ? entry.label : undefined, entry.items))}
      {noteFilter === 'all' && group('extracted', ui("我提取的模板"), extractedItems)}
      {noteFilter === 'all' && group('packs', ui("形象"), packItems)}
      {empty && !loadingLocal && !errors.length && <div className="library-empty">
        <PanelEmpty icon={<Layers3 size={20} />} title={noteFilter === 'stored' ? ui("还没有收起的便笺") : ui("这张桌面还没有便笺")} body={noteFilter === 'stored' ? ui("需要时，把便笺收起来，之后随时找回。") : ui("去市场挑一张，或从模板新建。")} />
        {noteFilter !== 'stored' && <Button variant="default" onClick={() => changeSection('discover')}><Store size={15} />{ui("逛逛市场")}</Button>}
      </div>}
    </>;
  };
  // Search covers everything the panel holds; the store's own matches and a pasted link follow the local ones.
  const localResults = searching ? <>
    {errorRows}
    {group('notes', ui("已获取"), [...activeItems, ...storedItems, ...extractedItems, ...packItems])}
    {group('templates', ui("Worka 官方"), officialItems)}
  </> : null;
  const localMatches = searching ? activeItems.length + storedItems.length + templateItems.length + packItems.length : 0;

  const navItem = (key: LibrarySection, icon: ReactNode, label: string, count?: number) =>
    <button aria-current={!searching && section === key ? 'page' : undefined} onClick={() => changeSection(key)}>{icon}<span>{label}</span>{!!count && <em>{count}</em>}</button>;
  return <aside className="utility-panel library-panel" aria-label={ui("市场")}>
    <PanelHeader icon={<Store size={16} />} title={ui("市场")} closeLabel={ui("关闭市场")} onClose={onClose} />
    <div className="library-shell">
      <nav className="library-nav" aria-label={ui("市场分区")}>
        <form className="library-search" role="search" onSubmit={event => { event.preventDefault(); setSubmitted(count => count + 1); }}>
          <Search size={15} aria-hidden="true" />
          <Input onKeyDownCapture={searchEscapeCapture} placeholder={ui("搜索或粘贴链接")} type="search" value={query} onChange={(event) => setQuery(event.currentTarget.value)} aria-label={ui("搜索便笺、模板和市场")} />
        </form>
        <div className="library-nav-items">
          {navItem('discover', <Sparkles size={16} />, ui("发现"))}
          <h4 className="library-nav-label">{ui("分类")}</h4>
          {navItem('note', <StickyNote size={16} />, ui("便笺"))}
          {navItem('desktop', <LayoutDashboard size={16} />, ui("整套桌面"))}
          {navItem('mascot', <Smile size={16} />, ui("形象"))}
          <h4 className="library-nav-label">{ui("我的")}</h4>
          {navItem('mine', <FolderOpen size={16} />, ui("已获取"), counts.all + extractedItems.length + (packs?.length ?? 0))}
          {navItem('updates', <RefreshCw size={16} />, ui("更新"), updateCount)}
        </div>
      </nav>
      <div className="library-main"><Suspense fallback={<p role="status">{ui("正在加载")}</p>}>
        {section === 'publish' && !searching ? <MarketPublishPanel key={`${desktopId}:${publishing}`} desktopId={desktopId} initial={publishing} onBack={() => changeSection('mine')} />
          : searching || section !== 'mine' ? <MarketPanel key={searching ? 'search' : section} page={section === 'publish' || section === 'mine' ? 'discover' : section} onPage={changeSection} officials={officials} onPublishDesktop={desktopId ? () => publish('desktop:' + desktopId) : undefined}
            query={query} submitted={submitted} localResults={localResults} localMatches={localMatches} onImportDesktop={onImportDesktop} desktopId={desktopId} onOpen={onOpen} onOpenSetup={onOpenSetup} onRestore={onRestore} />
          : <div className="library-scroll overflow-auto">{notesPage()}</div>}
      </Suspense></div>
    </div>
    {extracted && <Dialog open onOpenChange={open => { if (!open) setExtracted(null); }}>
      <DialogContent container={document.querySelector('dialog[open]')}>
        <DialogHeader>
          <DialogTitle>{ui.rich("已把“{p0}”存为模板", { p0: extracted.title })}</DialogTitle></DialogHeader>
            <div className="extract-result">
              {extracted.warnings.length ? <>
                <p>{ui.rich("分享前请检查下面 {p0} 处可能带有个人信息的内容：", { p0: extracted.warnings.length })}</p>
                <div className="extract-warnings overflow-auto"><ul>{extracted.warnings.map((warning, index) => <li key={index}><strong>{WARNING_LABELS[warning.kind]}</strong><span>{warning.file}{warning.line ? ui(" 第 {p0} 行", { p0: warning.line }) : ''}{warning.path ? ` ${warning.path}` : ''}</span>{warning.excerpt && <code>{warning.excerpt}</code>}</li>)}</ul></div>
              </> : <p>{ui.rich("没有发现路径、邮箱、密钥或业务数据，可以放心分享。")}</p>}
              <p className="extract-directory">{ui.rich("已加入“模板”，保存在 {p0}", { p0: <code>{extracted.directory}</code> })}</p>
            </div>
            <DialogFooter><Button variant="default" onClick={() => { setExtracted(null); changeSection('mine'); }}>{ui.rich("去看看")}</Button><Button variant="ghost" onClick={() => setExtracted(null)}>{ui.rich("知道了")}</Button></DialogFooter>
          </DialogContent>
        </Dialog>}
  </aside>;
}

export { groupRecentSessions, recentSessions, sessionTime } from './recent-session-rows';

export function RecentPanel({ sessions, notes = [], noteId, status, loading = false, onRetry, onClose, onOpenSession, onCreate,
  interrupted = [], continuing = false, onContinueAll, onContinueOne, onDismissInterrupted,
  counts, hasMore, loadingMore, onLoadMore, onQueryChange, serverSearch = false }: {
  sessions: SessionSummary[]; notes?: NoteSummary[]; noteId?: NoteId; status?: string; loading?: boolean; onRetry?: () => void; onClose: () => void;
  onOpenSession: (session: SessionSummary) => void; onCreate?: () => void;
  interrupted?: HostInterruptedConversation[]; continuing?: boolean;
  onContinueAll?: () => void; onContinueOne?: (item: HostInterruptedConversation) => void;
  onDismissInterrupted?: () => void;
  counts?: import('./use-session-history').SessionHistoryCounts; hasMore?: boolean; loadingMore?: boolean;
  onLoadMore?: () => void; onQueryChange?: (query:string) => void; serverSearch?: boolean;
}) {
  useHostLocale();
  const [query, setQuery] = useState("");
  const launcher = useMediaQuery(COMPACT_LAUNCHER_QUERY);
  const notesById = useMemo(() => new Map(notes.map(note => [note.id, note])), [notes]);
  const note = noteId ? notesById.get(noteId) : undefined;
  const conversations = noteId
    ? noteConversations(sessions, note).sort((a, b) => (Date.parse(b.updatedAt ?? "") || 0) - (Date.parse(a.updatedAt ?? "") || 0))
    : recentSessions(sessions);
  const filtered = serverSearch ? conversations : conversations.filter((session) => matchesQuery(query, session.title ?? ui("新对话"), ...(session.previousTitles ?? []), session.preview, session.noteId ? notesById.get(session.noteId)?.title : undefined));
  const groups = groupRecentSessions(filtered);
  const showSkeleton = loading && !onRetry && !filtered.length;
  if (hasMore && !groups.some(group=>group.key==='earlier')) groups.push({key:'earlier',label:ui('更早'),sessions:[]});
  return <aside className="utility-panel recent-panel" aria-label={noteId ? ui("便笺对话") : ui("最近对话")}>
    <PanelHeader icon={note ? <NoteIcon icon={note.icon} size={16} /> : <MessageCircle size={16} />} title={note?.title ?? (noteId ? ui("便笺对话") : ui("对话（列表）"))} count={(counts?.total ?? conversations.length) || undefined} onClose={onClose}
      action={onCreate && <button type="button" className="icon-button" aria-label={ui("新建对话")} title={ui("新建对话")} onClick={onCreate}><Plus size={16} /></button>} />
    <div className="panel-intro"><div className="relative"><div className="flex items-center gap-2"><Input onKeyDownCapture={searchEscapeCapture} placeholder={ui("按标题、内容或便笺筛选")} type="search" value={query} onChange={(event) => {setQuery(event.currentTarget.value);onQueryChange?.(event.currentTarget.value);}} aria-label={ui("筛选对话")} />{query.length > 0 && <Button type="button" variant="ghost" size="sm" aria-label={ui("清空搜索")} onClick={() => {setQuery("");onQueryChange?.("");}}>{ui("清空搜索")}</Button>}</div>
    </div></div>
    <div className="panel-scroll overflow-auto">
      {showSkeleton ? <div className="recent-list-skeleton" role="status" aria-label={status ?? ui('正在读取…')} aria-busy="true">
        {[0, 1].map(index => <div key={index} className="recent-row is-skeleton" aria-hidden="true">
          <span className="recent-skeleton-icon" />
          <span className="recent-row-copy"><span className="recent-skeleton-title" /><span className="recent-skeleton-preview" /></span>
          <span className="recent-skeleton-time" />
        </div>)}
      </div> : status && <div className="panel-status" role="status">{status}{onRetry && <Button variant="ghost" onClick={onRetry}>{ui('重试')}</Button>}</div>}
      {!noteId && interrupted.length > 0 && onContinueAll && onContinueOne && <section className="recent-group" aria-label={ui('重启中断的对话')}>
        <h3>{ui('继续 {p0} 个被中断的对话', {p0:interrupted.length})}</h3>
        <div className="panel-intro">
          <p>{ui('继续前会先核对已有工作，避免重复执行。')}</p>
        </div>
        <div className="recent-row">
          <Button size="sm" disabled={continuing} onClick={onContinueAll}>{ui('全部继续')}</Button>
          {onDismissInterrupted && <Button size="sm" variant="ghost" disabled={continuing} onClick={onDismissInterrupted}>{ui('忽略这些中断')}</Button>}
        </div>
        {interrupted.map(item => <div key={item.sessionId + ':' + item.endSeq} className="recent-row">
          <span className="ui-tile"><Bot size={16} /></span>
          <span className="recent-row-copy"><strong title={item.title ?? ui('新对话')}>{item.title ?? ui('新对话')}</strong></span>
          <span className="recent-row-side">
            <Button size="sm" variant="ghost" disabled={continuing} onClick={() => onContinueOne(item)}>{ui('继续此对话')}</Button>
          </span>
        </div>)}
      </section>}
      {groups.map(group => <section key={group.key} className={`recent-group is-${group.key}`} aria-label={group.label}>
        <h3>{group.label}<em>{counts?.[group.key as keyof typeof counts] ?? group.sessions.length}</em></h3>
        {group.sessions.map(session => {
          const note = session.noteId ? notesById.get(session.noteId) : undefined;
          return <button key={session.id} className="recent-row" onClick={() => onOpenSession(session)}>
            <span className="ui-tile" style={note ? noteTileStyle(note) : undefined}>{note ? <NoteIcon icon={note.icon} size={16} /> : <Bot size={16} />}</span>
            <span className="recent-row-copy">
              <strong>{cleanSessionTitle(session.title) || ui("新对话")}</strong>
              <small>{note && <span className="recent-row-note">{note.title}</span>}{cleanSessionPreview(session.preview) || (session.messageCount ? ui("{p0} 条消息", { p0: session.messageCount }) : session.hasMessages ? ui("还没有摘要") : ui("还没有发言"))}</small>
            </span>
            <span className="recent-row-side">
              <time>{sessionTime(session.updatedAt)}</time>
              {/* Waiting and running rows sit under their own heading; the running dot still shows the work is live. */}
              {session.status === 'running' && <StatusBadge tone="accent" dot live>{conversationStateLabel.running}</StatusBadge>}
            </span>
          </button>;
        })}
        {group.key==='earlier' && hasMore && onLoadMore && <Button variant="ghost" disabled={loadingMore} onClick={onLoadMore}>{loadingMore?ui('正在加载'):ui('加载更多历史记录')}</Button>}
      </section>)}
      {!loading && !status && !filtered.length && !hasMore && <PanelEmpty icon={<MessageCircle size={20} />} title={conversations.length || query ? ui("没有匹配的对话") : ui("还没有对话")} body={conversations.length || query ? ui("换一个筛选词试试。") : noteId ? ui("关闭列表后，在这张便笺的输入框中开始对话。") : launcher ? ui("点右下角的 + 开始一段对话。") : ui("双击画布空白处开始一段对话。")} />}
    </div>
  </aside>;
}

// ---- Activity ----

export type ActivityTab = 'todo' | 'recent' | 'archive';
export type ConversationRequest = Omit<ConversationTarget, 'anchor'>;
export const ASK_AGENT_PREFILL = '这次运行失败了，帮我看看为什么并修好它';
/** Pending approvals/questions and actual failures keep their original identity. */
export type AttentionItem =
{ kind: 'request'; key: string; interaction: SessionInteraction; sessionTitle?: string }
  | { kind: 'failure'; key: string; card: FailureCard }
  | { kind: 'notification'; key: string; notification: NotificationSummary; relatedNotifications?: NotificationSummary[]; count?: number };

/** Live interactive questions must be answered in their owner, never archived away. */
export function isQuestionNotification(notice: Pick<NotificationSummary, 'id'>): boolean {
  return isSessionInputNotificationKey(notice.id) || notice.id.startsWith('skill-question-notice:') || notice.id.startsWith('comment:');
}

export function isArchivableAttentionItem(item: AttentionItem): boolean {
  return item.kind === 'failure' || (item.kind === 'notification' && !isQuestionNotification(item.notification));
}

function actionNoticeGroupKey(notice: NotificationSummary): string | undefined {
  if (!notice.id.startsWith('schedule-review:')) return undefined;
  const scheduleKey = notice.scheduleId
    ?? (notice.target?.type === 'schedule' ? notice.target.id : undefined)
    ?? `${notice.noteId ?? ''}:${notice.title.replace(/^(?:Schedule needs review|计划需要核对)\s*[:：]\s*/u, '')}`;
  return `schedule-review-group:${scheduleKey}`;
}

export function attentionItems(interactions: SessionInteraction[], sessions: readonly SessionSummary[], failures: readonly FailureCard[], notifications: NotificationSummary[] = []): AttentionItem[] {
  const items: AttentionItem[] = pendingInteractions(interactions).map(interaction => ({ kind: 'request', key: `request:${interaction.id}`, interaction, sessionTitle: sessions.find(session => session.id === interaction.sessionId)?.title }));
  const notices = inboxNotifications(notifications, interactions).filter(item => item.kind === 'action' && !noticeEnded(item));
  const represented = new Set<string>();
  for (const card of failures) {
    const notice = notices.find(item => (item.runId === card.latestRunId || item.id === `run:${card.fingerprint}`)
      && !(item.target?.type === 'conversation' && item.target.id !== card.sessionId));
    if (!notice) continue;
    items.push({ kind: 'failure', key: `failure:${card.fingerprint}`, card });
    represented.add(notice.id);
  }
  const grouped = new Map<string, NotificationSummary[]>();
  for (const notification of notices) {
    if (represented.has(notification.id)) continue;
    const groupKey = actionNoticeGroupKey(notification);
    if (!groupKey) continue;
    const members = grouped.get(groupKey);
    if (members) members.push(notification);
    else grouped.set(groupKey, [notification]);
  }
  const emittedGroups = new Set<string>();
  for (const notification of notices) {
    if (represented.has(notification.id)) continue;
    const groupKey = actionNoticeGroupKey(notification);
    if (!groupKey) {
      items.push({ kind: 'notification', key: `notification:${notification.id}`, notification });
      continue;
    }
    if (emittedGroups.has(groupKey)) continue;
    emittedGroups.add(groupKey);
    const ordered = [...grouped.get(groupKey)!].sort((a, b) => (Date.parse(b.occurredAt ?? b.createdAt ?? '') || 0) - (Date.parse(a.occurredAt ?? a.createdAt ?? '') || 0));
    const lead = ordered[0]!;
    items.push({
      kind: 'notification',
      key: `notification:${lead.id}`,
      notification: lead,
      ...(ordered.length > 1 ? { relatedNotifications: ordered, count: ordered.length } : {}),
    });
  }
  return items;
}

export { activityCounts } from './PendingInteractions';

/** A failure opens its original conversation, retries, or offers diagnosis. */
export function failurePrimary(card: Pick<FailureCard, 'retryable' | 'sessionId'>): { key: 'session' | 'retry' | 'agent'; label: string } {
  if (card.sessionId) return { key: 'session', label: ui("打开对话") };
  if (card.retryable) return { key: 'retry', label: ui("重试") };
  return { key: 'agent', label: ui("交给 AI") };
}

/** Archive actual failures and non-question action notices; live questions stay actionable. */
export interface ArchiveTargets {
  fingerprints: string[];
  notifications?: { id: string; occurrenceId?: string }[];
}
export function archiveTargets(items: readonly AttentionItem[]): ArchiveTargets {
  const fingerprints: string[] = [];
  const notifications: { id: string; occurrenceId?: string }[] = [];
  for (const item of items) {
    if (item.kind === 'failure') fingerprints.push(item.card.fingerprint, ...item.card.related ?? []);
    else if (item.kind === 'notification' && !isQuestionNotification(item.notification)) {
      for (const notice of item.relatedNotifications ?? [item.notification]) {
        notifications.push({ id: notice.id, ...(notice.occurrenceId ? { occurrenceId: notice.occurrenceId } : {}) });
      }
    }
  }
  return notifications.length ? { fingerprints, notifications } : { fingerprints };
}
export async function archiveFailures(rpc: import('./api').WorkbenchRpc, targets: ArchiveTargets) {
  await Promise.all([
    targets.fingerprints.length ? rpc('run.archiveFailure', { fingerprints: targets.fingerprints }) : undefined,
    ...(targets.notifications ?? []).map(notice => rpc('notification.archive', { notificationId: notice.id, ...(notice.occurrenceId ? { occurrenceId: notice.occurrenceId } : {}) })),
  ]);
}
export async function restoreFailures(rpc: import('./api').WorkbenchRpc, targets: ArchiveTargets) {
  await Promise.all([
    targets.fingerprints.length ? rpc('run.unarchiveFailure', { fingerprints: targets.fingerprints }) : undefined,
    ...(targets.notifications ?? []).map(notice => rpc('notification.unarchive', { notificationId: notice.id })),
  ]);
}

/** What 活动 drills into: one run or one past notice. Lists stay flat; detail replaces them. */
export type ActivityDetail =
{ kind: 'run'; key: string; title: string; source?: string; runId: string; card?: FailureCard; restore?: ArchiveTargets }
  | { kind: 'notification'; key: string; notification: NotificationSummary; restore?: ArchiveTargets };

export function visibleRecentNotifications(notifications: readonly NotificationSummary[], now = Date.now()): NotificationSummary[] {
  return notifications.filter(item => {
    if (item.kind !== 'info' || noticeEnded(item)) return false;
    if (!item.readAt) return true;
    const at = Date.parse(item.occurredAt ?? item.createdAt ?? '') || 0;
    return at === 0 || now - at <= RECENT_INFO_NOTIFICATION_WINDOW_MS;
  });
}

export function ActivityPanel({ initialDetail, desktopId, notes = [], failures, interactions, sessions, notifications, loadError, onOpenSession, onOpenConversation, onOpenNotification, onRead, onClose, onOpenState, routed = false }: RunTimelineHandlers & {
  routed?: boolean;
  initialDetail?: ActivityDetail; desktopId?: string; notes?: NoteSummary[]; failures: readonly FailureCard[];
  interactions: SessionInteraction[]; sessions: SessionSummary[]; notifications: NotificationSummary[]; loadError?: string;
  onOpenSession: (sessionId: string) => void; onOpenConversation: (target: ConversationRequest) => void;
  onOpenNotification: (notification: NotificationSummary) => void; onRead: (notification: NotificationSummary) => void; onClose: () => void;
}) {
  useHostLocale();
  const rpc = useWorkbenchRpc();
  const items = useMemo(() => attentionItems(interactions, sessions, failures, notifications), [interactions, sessions, failures, notifications]);
  const recentNotices = useMemo(() => visibleRecentNotifications(notifications), [notifications]);
  const unreadRecent = useMemo(() => recentNotices.filter(item => !item.readAt), [recentNotices]);
  const [tab, setTab] = useState<ActivityTab>(() => items.length ? 'todo' : 'recent');
  const [detail, setDetail] = useState<ActivityDetail | undefined>(initialDetail);
  useEffect(() => { if (initialDetail) setDetail(initialDetail); }, [initialDetail]);
  const [bulk, setBulk] = useState<{ busy?: boolean; done?: { targets: ArchiveTargets; count: number }; error?: string }>({});
  useEscapeBack(Boolean(detail) && !routed, escapeLayer.panel + 0.1, () => setDetail(undefined));
  const archivable = items.filter(isArchivableAttentionItem);
  const waiting = items.length - archivable.length;
  const handlers = { onOpenSession, onOpenState };
  const archiveAll = async () => {
    const targets = archiveTargets(archivable);
    setBulk({ busy: true });
    try { await archiveFailures(rpc, targets); setBulk({ done: { targets, count: archivable.length } }); }
    catch (cause) { setBulk({ error: errorMessage(cause) }); }
  };
  const undo = async (targets: ArchiveTargets) => {
    setBulk({ busy: true });
    try { await restoreFailures(rpc, targets); setBulk({}); } catch (cause) { setBulk({ error: errorMessage(cause) }); }
  };
  const markAllRecentRead = () => {
    for (const item of unreadRecent) onRead(item);
  };
  const show = (next: ActivityDetail) => setDetail(next);
  const tabName = { todo: ui("待处理"), recent: ui("最近"), archive: ui("已归档") } as const;
  const detailTitle = detail?.kind === 'notification' ? detail.notification.title : detail?.title;
  const detailSubtitle = detail?.kind === 'run' ? detail.source : detail?.kind === 'notification' ? `${notificationSourceLabel(detail.notification)} · ${notificationAppearance(detail.notification).label} · ${relativeTime(detail.notification.occurredAt ?? detail.notification.createdAt)}` : undefined;
  return <aside className={`utility-panel activity-panel${detail ? ' is-detail' : ''}`} style={routed ? { zIndex: 'var(--z-note-detail)' } : undefined} aria-label={ui("通知")}>
    {detail
      ? <PanelHeader icon={null} onBack={routed ? onClose : () => setDetail(undefined)} backLabel={ui("返回{p0}", { p0: tabName[tab] })} title={detailTitle} subtitle={detailSubtitle} closeLabel={ui("关闭")} onClose={onClose} />
      : <PanelHeader icon={<Bell size={16} />} title={ui("通知")} subtitle={items.length ? ui("{p0} 件事等你处理", { p0: items.length }) : undefined} closeLabel={ui("关闭")} onClose={onClose} />}
    {/* The list stays mounted under a detail, so going back keeps its scroll position and loaded pages. */}
    <div className="activity-view" hidden={Boolean(detail)}>
      <div className="activity-toolbar">
        <div className="activity-tabs library-filters" role="tablist" aria-label={ui("通知")}>
          {(['todo', 'recent', 'archive'] as const).map(key => <button key={key} role="tab" aria-selected={tab === key} aria-pressed={tab === key} onClick={() => setTab(key)}>{tabName[key]}{key === 'todo' && items.length ? <span>{items.length}</span> : null}</button>)}
        </div>
        {tab === 'todo' && archivable.length > 1 && <Button size="sm" variant="ghost" disabled={bulk.busy} onClick={() => void archiveAll()}>{ui.rich("{p0}全部归档", { p0: bulk.busy ? <LoaderCircle size={16} className="animate-spin" /> : <Archive size={13} /> })}</Button>}
        {tab === 'recent' && unreadRecent.length > 0 && <Button size="sm" variant="ghost" onClick={markAllRecentRead}>{ui.rich("{p0}全部已读", { p0: <Check size={13} /> })}</Button>}
      </div>
      <div className="panel-scroll activity-scroll overflow-auto" role="tabpanel" aria-label={tabName[tab]}>
        {loadError && <p className="panel-status is-error" role="alert"><AlertCircle size={13} />{loadError}</p>}
        {tab === 'todo' && <>
          {bulk.done && <div className="activity-undo" role="status"><span>{ui.rich("已归档 {p0} 件{p1}", { p0: bulk.done.count, p1: waiting ? ui("，等你回答的 {p0} 件留在这里", { p0: waiting }) : '' })}</span><Button size="sm" variant="ghost" disabled={bulk.busy} onClick={() => void undo(bulk.done!.targets)}>{ui.rich("撤销")}</Button></div>}
          {bulk.error && <p className="panel-status is-error" role="alert"><AlertCircle size={13} />{bulk.error}</p>}
          {items.map(item => <AttentionCard key={item.key} item={item} notes={notes} onOpenConversation={onOpenConversation} onOpenNotification={onOpenNotification} onShowDetails={show} {...handlers} />)}
          {!items.length && <PanelEmpty icon={<Check size={20} />} title={ui("没有需要你处理的事")} body={ui("等你回答、批准或处理的事项会出现在这里。")} />}
        </>}
        {tab === 'recent' && <RecentTab desktopId={desktopId} notifications={recentNotices} onRead={onRead} onShow={show} />}
        {tab === 'archive' && <ArchiveTab desktopId={desktopId} notifications={notifications} onShow={show} />}
    </div>
    </div>
    {detail && <div className="panel-scroll activity-scroll activity-detail overflow-auto">
      <ActivityDetailView key={detail.key} detail={detail} onOpenConversation={onOpenConversation} onOpenNotification={onOpenNotification} onReadNotification={onRead} onDone={() => setDetail(current => current === detail ? undefined : current)} {...handlers} />
    </div>}
  </aside>;
}

/** The body of one drilled-in item: why it happened, the run behind it, and what to do next. */
export function ActivityDetailView({ detail, onOpenConversation, onOpenNotification, onReadNotification, onDone, onOpenSession, onOpenState }: RunTimelineHandlers & {
  detail: ActivityDetail; onOpenConversation: (target: ConversationRequest) => void; onOpenNotification?: (notification: NotificationSummary) => void; onReadNotification?: (notification: NotificationSummary) => void; onDone?: () => void;
}) {
  useHostLocale();
  const rpc = useWorkbenchRpc();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const restore = async () => {
    if (!detail.restore) return;
    setBusy(true); setError('');
    try { await restoreFailures(rpc, detail.restore); onDone?.(); } catch (cause) { setError(errorMessage(cause)); } finally { setBusy(false); }
  };
  if (detail.kind === 'notification') return <NotificationDetailView key={JSON.stringify([detail.notification.id, detail.notification.occurrenceId])} notification={detail.notification} onOpen={onOpenNotification} onRead={onReadNotification} restore={detail.restore ? { busy, error, onRestore: () => void restore() } : undefined} />;
  const card = detail.card;
  const technical = card && readableReason(card.reason) !== card.reason.trim() ? card.reason : undefined;
  const askAgent = (value: FailureCard) => onOpenConversation({ ...(value.noteId ? { noteId: value.noteId } : {}), newSession: true, prefill: ASK_AGENT_PREFILL, context: { runId: value.latestRunId, failureFingerprint: value.fingerprint } });
  const actions = [
    card?.sessionId && failurePrimary(card).key !== 'session' && <Button key="session" size="sm" variant="ghost" onClick={() => onOpenSession?.(card.sessionId!)}><MessageCircle size={13} />{ui.rich("打开对话")}</Button>,
    card && failurePrimary(card).key !== 'agent' && <Button key="agent" size="sm" variant="ghost" onClick={() => askAgent(card)}><Bot size={13} />{ui.rich("交给 AI 看看")}</Button>,
    detail.restore && <Button key="restore" size="sm" variant="ghost" disabled={busy} onClick={() => void restore()}>{ui.rich("{p0}放回待处理", { p0: busy ? <LoaderCircle size={16} className="animate-spin" /> : <RotateCcw size={13} /> })}</Button>,
  ].filter(Boolean);
  return <div className="activity-detail-body">
    {technical && <p className="activity-card-reason">{ui.rich("技术原因：{p0}", { p0: technical })}</p>}
    <RunTimeline runId={detail.runId} variant="page" onOpenSession={onOpenSession} onOpenState={onOpenState} />
    {actions.length > 0 && <div className="activity-card-actions">{actions}</div>}
    {error && <p className="panel-status is-error" role="alert"><AlertCircle size={13} />{error}</p>}
  </div>;
}

/** Keep one full body only while its detail is open; archive rows remain metadata-only. */
function NotificationDetailView({ notification, onOpen, onRead, restore }: { notification: NotificationSummary; onOpen?: (notification: NotificationSummary) => void; onRead?: (notification: NotificationSummary) => void; restore?: { busy: boolean; error: string; onRestore: () => void } }) {
  const rpc = useWorkbenchRpc();
  const [loaded, setLoaded] = useState<NotificationSummary>();
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const needsBody = notification.bodyLoaded === false;
  useEffect(() => {
    setLoaded(undefined); setError('');
    if (!needsBody) return;
    const controller = new AbortController();
    void rpc('notification.get', { notificationId: notification.id, occurrenceId: notification.occurrenceId }, { signal: controller.signal }).then(value => {
      if (controller.signal.aborted) return;
      if (value.id !== notification.id || (notification.occurrenceId && value.occurrenceId !== notification.occurrenceId)) throw new Error(ui("通知已有新事件，请返回后重新打开"));
      if (value.bodyLoaded === false) throw new Error(ui("无法读取通知详情"));
      setLoaded(normalizeNotification(value, 0));
    }).catch(cause => { if (!controller.signal.aborted) setError(errorMessage(cause, ui("无法读取通知详情"))); });
    return () => controller.abort();
  }, [rpc, notification.id, notification.occurrenceId, needsBody, retry]);
  const current = needsBody ? loaded ?? notification : notification;
  const observed = useRef(false);
  useEffect(() => {
    if (current.bodyLoaded === false || current.readAt || !onRead || observed.current) return;
    observed.current = true;
    onRead(current);
  }, [current, onRead]);
  const loading = needsBody && !loaded && !error;
  const hasLink = Boolean(current.target || current.noteId || current.sessionId || current.href);
  const hasActions = Boolean((hasLink && onOpen) || restore);
  const cleanDetailText = (text: string) => text.replace(/^(?:失败|Failed)\s*[：:]\s*(?:[A-Za-z]*Error|Error)\s*:\s*/iu, "").replace(/\berror\s*·\s*/gi, "");
  return <div className="activity-detail-body">
    {current.body ? <div className="inbox-markdown"><ReactMarkdown remarkPlugins={[remarkGfm]} components={{ a: ExternalAnchor }}>{cleanDetailText(current.body)}</ReactMarkdown></div> : current.summary && <p className="activity-detail-text">{cleanDetailText(current.summary)}</p>}
    {loading && <p className="panel-status" role="status"><LoaderCircle size={16} className="animate-spin" />{ui.rich("正在读取详情…")}</p>}
    {error && <p className="panel-status is-error" role="alert"><AlertCircle size={13} />{error}<Button size="sm" variant="ghost" onClick={() => setRetry(value => value + 1)}>{ui.rich("重试")}</Button></p>}
    {hasActions && <div className="activity-card-actions">
      {hasLink && onOpen && <Button size="sm" variant="secondary" onClick={() => onOpen(current)}>{notificationActionLabel(current)}<ChevronRight size={13} /></Button>}
      {restore && <Button size="sm" variant="ghost" disabled={restore.busy} onClick={restore.onRestore}>{ui.rich("{p0}放回待处理", { p0: restore.busy ? <LoaderCircle size={16} className="animate-spin" /> : <RotateCcw size={13} /> })}</Button>}
    </div>}
    {restore?.error && <p className="panel-status is-error" role="alert"><AlertCircle size={13} />{restore.error}</p>}
  </div>;
}

function localizeHeadline(text: string): string {
  return uiLocale().startsWith('zh')
    ? text.replace(/:\s*This turn needs your attention$/i, '：这轮对话需要你处理')
    : text;
}

function localizeActionRepairNotice(notice: NotificationSummary, notes: readonly NoteSummary[] = []): { title: string; body?: string } {
  if (!notice.id.startsWith('action-repair:')) return { title: localizeHeadline(notice.title), body: notice.summary };
  const noteTitle = notice.noteId ? notes.find(n => n.id === notice.noteId)?.title : undefined;
  const actionMatch = /^(?:Action needs review|动作需要核对)\s*[:：]\s*(.+)$/u.exec(notice.title);
  if (!actionMatch && !noteTitle) return { title: notice.title, body: notice.summary };
  const rawAction = actionMatch?.[1]?.trim() ?? '';
  return {
    title: noteTitle ? ui('便笺「{p0}」的自动动作需核对', { p0: noteTitle }) : notice.title,
    body: rawAction ? ui('自动动作「{p0}」已暂停重复运行，请打开便笺核对上次结果后再恢复。', { p0: rawAction }) : notice.summary,
  };
}

/** Every item has the same shape: where it came from, one sentence of what happened, why, at most two buttons, and the run behind it. */
export function AttentionCard({ item, notes = [], onOpenConversation, onOpenSession, onOpenNotification, onShowDetails }: RunTimelineHandlers & { item: AttentionItem; notes?: readonly NoteSummary[]; onOpenConversation: (target: ConversationRequest) => void; onOpenNotification?: (notification: NotificationSummary) => void; onShowDetails?: (detail: ActivityDetail) => void }) {
  useHostLocale();
  const rpc = useWorkbenchRpc();
  const [busy, setBusy] = useState<'primary' | 'resolve' | 'archive' | null>(null);
  const [message, setMessage] = useState<{ tone: 'error' | 'info'; text: string }>();
  const run = async (kind: 'primary' | 'resolve' | 'archive', work: () => Promise<void>) => {
    setBusy(kind); setMessage(undefined);
    try { await work(); } catch (cause) { setMessage({ tone: 'error', text: errorMessage(cause) }); } finally { setBusy(null); }
  };
  const askAgent = (value: FailureCard) => onOpenConversation({ ...(value.noteId ? { noteId: value.noteId } : {}), newSession: true, prefill: ASK_AGENT_PREFILL, context: { runId: value.latestRunId, failureFingerprint: value.fingerprint } });

  let tone: 'danger' | 'warning', icon: ReactNode, source: string, meta: string | undefined, title: string, body: string | undefined;
  let primary: { label: string; press: () => void } | undefined, details: ActivityDetail | undefined;
  const archivable = isArchivableAttentionItem(item);
  const resolvableReview = item.kind === 'notification' && (item.notification.id.startsWith('action-repair:') || item.notification.id.startsWith('schedule-review:'));
  if (item.kind === 'request') {
    const { interaction } = item;
    tone = 'warning'; icon = <MessageCircle size={13} />; source = item.sessionTitle || ui("后台对话");
    title = interaction.kind === 'approval' ? ui("等你批准才能继续") : ui("等你回答才能继续"); body = interaction.prompt;
    primary = { label: ui("打开对话"), press: () => onOpenSession?.(interactionDestination(interaction)!) };
  } else if (item.kind === 'notification') {
    const notice = item.notification;
    const localized = localizeActionRepairNotice(notice, notes);
    tone = notice.sourceStatus === 'failed' ? 'danger' : 'warning'; icon = <NotificationIcon item={notice} size={13} />;
    source = notificationKindLabel(notice.kind); title = localized.title; body = localized.body;
    const when = relativeTime(notice.occurredAt ?? notice.createdAt);
    meta = item.count && item.count > 1 ? `${ui("{p0} 次 · ", { p0: item.count })}${when}` : when;
    details = { kind: 'notification', key: item.key, notification: notice };
    if (onOpenNotification && (notice.target || notice.noteId || notice.sessionId || notice.href)) {
      primary = { label: notificationActionLabel(notice), press: () => onOpenNotification(notice) };
    }
  } else {
    const card = item.card;
    const main = failurePrimary(card);
    tone = card.status === 'failed' ? 'danger' : 'warning'; icon = <AlertCircle size={13} />; source = card.subject;
    meta = `${card.count > 1 ? ui("{p0} 次 · ", { p0: card.count }) : ''}${sinceText(card.lastAt)}`;
    title = localizeHeadline(card.headline);
    body = [readableReason(card.reason), card.nextText].filter(Boolean).join('\n');
    if (card.latestRunId) details = { kind: 'run', key: item.key, title: card.headline, source: card.subject, runId: card.latestRunId, card };
    primary = { label: main.label, press: () => {
      if (main.key === 'session') onOpenSession?.(card.sessionId!);
      else if (main.key === 'agent') askAgent(card);
      else void run('primary', async () => { await rpc('run.retry', { runId: card.latestRunId }); setMessage({ tone: 'info', text: ui("已重新运行，结果会出现在“最近”里。") }); });
    } };
  }
  return <article className={`activity-card is-${tone}`}>
    <div className="activity-card-meta"><span className="activity-card-kind">{icon}{source}</span>{meta && <time>{meta}</time>}</div>
    <strong className="activity-card-title">{title}</strong>
    {body && <p className="activity-card-body">{body}</p>}
    <div className="activity-card-actions">
      {primary && <Button size="sm" variant="default" disabled={busy !== null} onClick={primary.press}>{busy === 'primary' && <LoaderCircle size={16} className="animate-spin" />}{primary.label}</Button>}
      {resolvableReview && item.kind === 'notification' && <Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => void run('resolve', async () => {
        const targets = item.relatedNotifications ?? [item.notification];
        await Promise.all(targets.map(notice => rpc('notification.resolve', { notificationId: notice.id, occurrenceId: notice.occurrenceId })));
      })}>{busy === 'resolve' && <LoaderCircle size={16} className="animate-spin" />}{ui('已核对并处理')}</Button>}
      {archivable && <Button size="sm" variant="ghost" disabled={busy !== null} aria-label={ui("归档：它恢复后再出问题才会回来")} onClick={() => void run('archive', () => archiveFailures(rpc, archiveTargets([item])))}>{ui.rich("{p0}归档", { p0: busy === 'archive' && <LoaderCircle size={16} className="animate-spin" /> })}</Button>}
      {details && <button type="button" className="activity-card-more" onClick={() => onShowDetails?.(details!)}>{ui("查看经过")}<ChevronRight size={12} /></button>}
    </div>
    {message && <p className={`activity-card-message is-${message.tone}`} role={message.tone === 'error' ? 'alert' : 'status'}>{message.text}</p>}
  </article>;
}

/**
 * The part of a failure reason a person can read: no "Error:" prefix, and only the clauses
 * written in Chinese ("推理未完成：error · adapter requires…" → "推理未完成"). The full text
 * stays under 查看经过.
 */
/** A skill as this view's language shows it: a template's authored translation, never a desk note's own name. */
function localizedSkill(skill: Skill): Skill {
  let locale = uiLocale();
  while (locale && !(skill.locales && Object.hasOwn(skill.locales, locale))) locale = locale.includes('-') ? locale.slice(0, locale.lastIndexOf('-')) : '';
  const copy = locale ? skill.locales![locale] : undefined;
  if (!copy) return skill;
  return { ...skill, ...(skill.source === 'note' ? {} : { title: copy.name }), ...(copy.summary ? { description: copy.summary } : {}) };
}

export function readableReason(reason?: string) {
  const text = reason?.replace(/^(?:[A-Za-z]*Error|Error):\s*/, '').trim();
  if (!text) return undefined;
  const cjk = /[㐀-鿿]/;
  const clauses = text.split(/\s+·\s+/).filter(clause => cjk.test(clause))
    .map(clause => clause.replace(/[：:]\s*[\x20-\x7e]+$/, '').trim()).filter(Boolean);
  return clauses.length ? clauses.join('，') : undefined;
}

/** One row of 已归档: what it was, how it left 待处理, and whether it can go back. */
export interface ArchiveRow { key: string; title: string; source: string; status: string; at: number; runId?: string; restore?: ArchiveTargets }

export function archiveRows(value: { failures: readonly FailureCard[] } | undefined): ArchiveRow[] {
  if (!value) return [];
  const rows: ArchiveRow[] = value.failures.map(card => {
    // Only the owner's own archive of a still-running incident can be taken back; history and recoveries are closed.
    const back = card.archivedAt !== undefined;
    return { key: `failure:${card.fingerprint}`, title: card.headline, source: card.subject, status: card.closedBy === 'recovered' ? ui("已自动恢复") : ui("已归档"), at: card.lastAt, runId: card.latestRunId,
      ...(back ? { restore: { fingerprints: [card.fingerprint, ...card.related ?? []] } } : {}) };
  });
  return rows.sort((a, b) => b.at - a.at);
}

/** A list row that drills in: icon · title · one line · time · chevron. Rows without anything behind them stay static. */
function ActivityRow({ icon, title, count, line, at, tone, onOpen }: { icon: ReactNode; title: string; count?: number; line: string; at: string; tone?: string; onOpen?: () => void }) {
  useHostLocale();
  const content = <>{icon}<span className="activity-done-copy"><strong>{title}{count !== undefined && count > 1 && <em>{ui.rich("{p0} 次", { p0: count })}</em>}</strong><small>{line}</small></span><time>{at}</time>{onOpen && <ChevronRight size={13} />}</>;
  return <div className="activity-done-row" data-tone={tone}>{onOpen ? <button type="button" onClick={onOpen}>{content}</button> : <div className="activity-done-static">{content}</div>}</div>;
}

/** 已归档: archived failures, then earlier notices, read page by page. */
function ArchiveTab({ desktopId, notifications, onShow }: { desktopId?: string; notifications: NotificationSummary[]; onShow: (detail: ActivityDetail) => void }) {
  const locale = useHostLocale();
  const host = useContext(ResourceClientContext);
  const archived = useResourceValue<{ failures: FailureCard[] }>(host, 'desktop.archive', desktopId ? { desktopId } : null);
  const rows = useMemo(() => archiveRows(archived.value), [archived.value, locale]);
  const history = useNotificationHistory(notifications);
  const loading = (archived.loading && !archived.value) || (history.loading && !history.items.length);
  const grouped = rows.length > 0 && history.items.length > 0;
  return <section className="activity-completed" aria-label={ui("已归档")}><WorkspaceSectionNotice section="notifications" />
    {loading && <p className="panel-status" role="status"><LoaderCircle size={16} className="animate-spin" />{ui.rich("正在读取…")}</p>}
    {archived.error && <p className="panel-status is-error" role="alert"><AlertCircle size={13} />{archived.error}</p>}
    {grouped && <h3 className="activity-group-label">{ui("失败记录")}</h3>}
    {rows.map(row => <ActivityRow key={row.key} icon={<AlertCircle size={13} />} title={row.title} line={`${row.source} · ${row.status}`} at={sinceText(row.at)}
      onOpen={row.runId ? () => onShow({ kind: 'run', key: row.key, title: row.title, source: `${row.source} · ${row.status}`, runId: row.runId!, ...(row.restore ? { restore: row.restore } : {}) }) : undefined} />)}
    {grouped && <h3 className="activity-group-label">{ui("通知")}</h3>}
    {history.items.map(notification => {
      const restore = notification.kind === 'action' && notification.archivedAt && !notification.clearedAt && !isQuestionNotification(notification)
        ? { fingerprints: [], notifications: [{ id: notification.id, ...(notification.occurrenceId ? { occurrenceId: notification.occurrenceId } : {}) }] }
        : undefined;
      return <NotificationRow key={notification.id} notification={notification} onOpen={() => onShow({ kind: 'notification', key: notification.id, notification, ...(restore ? { restore } : {}) })} />;
    })}
    {history.error && <p className="panel-status is-error" role="alert"><AlertCircle size={13} />{history.error}<Button size="sm" variant="ghost" onClick={history.retry}>{ui.rich("重试")}</Button></p>}
    {history.more && <Button className="activity-history-more" size="sm" variant="ghost" onClick={() => void history.loadMore()} disabled={history.loading}>{history.loading ? ui("正在读取…") : ui("加载更早的通知")}</Button>}
    {!loading && !rows.length && !history.items.length && !archived.error && !history.error && <PanelEmpty icon={<Archive size={20} />} title={ui("没有归档的事")} body={ui("归档的失败和结束的通知，在这里保留 30 天。")} />}
  </section>;
}

/** The outcome under a recent row: the plain "完成" adds nothing once the row names the thing. */
export function recentLine(row: Pick<RecentDone, 'kind' | 'what' | 'text'>): string {
  const raw = readableText(row.text).text ?? '';
  const outcome = raw.trim() === 'needs-input' ? raw.trim() : plainSummary(raw);
  const said = /^完成[，,]?内容有变化$/.test(outcome) ? ui("有更新") : /^完成[。.]?$/.test(outcome) ? '' : outcome;
  if (row.kind === 'conversation') return said || ui("这轮对话结束");
  return said ? `${row.what} · ${said}` : ui("{p0}运行结束", { p0: row.what });
}

const RECENT_ICON = { conversation: MessageCircle, link: Layers3, schedule: RotateCcw, memory: FileText } as const;

type RecentEntry =
  | { type: 'notification'; notification: NotificationSummary; members: NotificationSummary[]; at: number }
  | { type: 'run'; row: RecentDone; at: number };

export function foldRecentEntries(notices: readonly NotificationSummary[], rows: readonly RecentDone[]): RecentEntry[] {
  const raw: RecentEntry[] = [
    ...notices.map(notification => ({ type: 'notification' as const, notification, members: [notification], at: Date.parse(notification.occurredAt ?? notification.createdAt ?? '') || 0 })),
    ...rows.map(row => ({ type: 'run' as const, row, at: row.at })),
  ].sort((a, b) => b.at - a.at);
  const folded: RecentEntry[] = [];
  for (const entry of raw) {
    const previous = folded.at(-1);
    if (entry.type === 'notification' && previous?.type === 'notification'
      && previous.notification.source === entry.notification.source
      && previous.notification.title === entry.notification.title) {
      previous.members.push(entry.notification);
      continue;
    }
    folded.push(entry);
  }
  return folded;
}

function RecentTab({ desktopId, notifications, onRead, onShow }: { desktopId?: string; notifications: NotificationSummary[]; onRead: (notification: NotificationSummary) => void; onShow: (detail: ActivityDetail) => void }) {
  useHostLocale();
  const host = useContext(ResourceClientContext);
  const recent = useResourceValue<RecentDone[]>(host, 'desktop.recentDone', desktopId ? { desktopId } : null);
  const notifiedRuns = new Set(notifications.map(item => item.runId).filter(Boolean));
  const rows = (recent.value ?? []).filter(row => !notifiedRuns.has(row.runId));
  const entries = useMemo(() => foldRecentEntries(notifications, rows), [notifications, rows]);
  return <section className="activity-completed" aria-label={ui("最近")}>
    {recent.loading && !recent.value && <p className="panel-status" role="status"><LoaderCircle size={16} className="animate-spin" />{ui.rich("正在读取…")}</p>}
    {recent.error && <p className="panel-status is-error" role="alert"><AlertCircle size={13} />{recent.error}</p>}
    {entries.map(entry => {
      if (entry.type === 'notification') {
        const { notification, members } = entry;
        const unread = members.some(member => !member.readAt);
        return <NotificationRow key={notification.id} notification={notification} count={members.length} unread={unread} onOpen={() => {
          for (const extra of members.slice(1)) if (!extra.readAt) onRead(extra);
          onShow({ kind: 'notification', key: notification.id, notification });
        }} />;
      }
      const { row } = entry, Icon = RECENT_ICON[row.kind];
      const line = recentLine(row);
      return <ActivityRow key={row.runId} icon={<Icon size={13} />} title={row.label} count={row.count} line={line} at={sinceText(row.at)}
        onOpen={() => onShow({ kind: 'run', key: row.runId, title: row.label, source: line, runId: row.runId })} />;
    })}
    {!recent.loading && !rows.length && !notifications.length && !recent.error && <PanelEmpty icon={<Check size={20} />} title={ui("最近没有完成的事")} body={ui("已结束的对话、交接和计划，会按时间列在这里。")} />}
  </section>;
}

/** Earlier notices from the notification archive, first page on mount, later pages on request. */
function useNotificationHistory(notifications: NotificationSummary[]) {
  const rpc = useWorkbenchRpc();
  const [items, setItems] = useState<NotificationSummary[]>([]);
  const [cursor, setCursor] = useState<string>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  const request = useRef<AbortController | undefined>(undefined);
  // A new or archived notice refreshes the first page; body and read-state changes do not.
  const signal = notifications.map(item => `${item.id}:${item.occurrenceId ?? ''}:${item.archivedAt ?? ''}:${item.clearedAt ?? ''}`).join('\u0000');
  useEffect(() => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setLoading(true); setCursor(undefined);
    void rpc('notification.page', { includeResolved: true, historyOnly: true, metadataOnly: true, limit: NOTIFICATION_HISTORY_PAGE_LIMIT }, { signal: controller.signal }).then(value => {
      if (controller.signal.aborted) return;
      const page = value as NotificationListPage;
      setItems(Array.isArray(page.items) ? page.items.map(normalizeNotification) : []);
      setCursor(typeof page.nextCursor === 'string' ? page.nextCursor : undefined);
      setError(null);
    }).catch(cause => { if (!controller.signal.aborted) setError(errorMessage(cause, ui("无法读取历史记录"))); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [retry, signal]);
  const loadMore = async () => {
    if (!cursor || loading) return;
    const controller = new AbortController();
    request.current?.abort();
    request.current = controller;
    setLoading(true);
    try {
      const page = await rpc('notification.page', { includeResolved: true, historyOnly: true, metadataOnly: true, limit: NOTIFICATION_HISTORY_PAGE_LIMIT, cursor }, { signal: controller.signal });
      if (controller.signal.aborted) return;
      setItems(current => [...current, ...page.items.map(normalizeNotification)]);
      setCursor(typeof page.nextCursor === 'string' ? page.nextCursor : undefined);
      setError(null);
    } catch (cause) { if (!controller.signal.aborted) setError(errorMessage(cause, ui("无法读取更多历史记录"))); }
    finally { if (!controller.signal.aborted) setLoading(false); }
  };
  const visible = items.filter(noticeEnded).sort((a, b) => (Date.parse(b.occurredAt ?? b.createdAt ?? '') || 0) - (Date.parse(a.occurredAt ?? a.createdAt ?? '') || 0));
  return { items: visible, loading, error, more: Boolean(cursor), loadMore, retry: () => setRetry(value => value + 1) };
}

function cleanNotificationExcerpt(raw?: string) {
  if (!raw) return '';
  let text = raw.replace(/^(?:失败|Failed)\s*[：:]\s*/iu, "").replace(/^(?:[A-Za-z]*Error|Error)\s*:\s*/u, "").trim();
  const jsonMsg = /"message"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(text);
  const jsonCode = /"code"\s*:\s*(?:"((?:[^"\\]|\\.)*)"|(\d+))/.exec(text);
  const extracted = jsonMsg?.[1]?.replace(/\\"/g, '"').replace(/\\n/g, ' ').trim() || jsonCode?.[1]?.trim() || jsonCode?.[2]?.trim();
  if (extracted) {
    text = text.replace(/(?:error\s*·\s*)?(?:\d{3}\s*:\s*)?\{[\s\S]*$/i, extracted).trim();
  } else if (/\{[\s\S]*"error"\s*:/.test(text)) {
    text = text.replace(/(?:error\s*·\s*)?(?:\d{3}\s*:\s*)?\{[\s\S]*$/i, "").replace(/[：:\s·]+$/, "").trim();
  }
  return text.replace(/\berror\s*·\s*/gi, "");
}

/** One ended or recent notice: what kind, its title, one line of it, and how it ended. Opening it shows the full text. */
export const NotificationRow = memo(function NotificationRow({ notification, count, unread, onOpen }: { notification: NotificationSummary; count?: number; unread?: boolean; onOpen: () => void }) {
  useHostLocale();
  const isUnread = unread ?? !notification.readAt;
  const rawExcerpt = notification.summary ?? notification.body?.replace(/^#{1,6}\s+/gm, "").replace(/[*`]/g, "").replace(/\s+/g, " ").slice(0, 160);
  const excerpt = cleanNotificationExcerpt(rawExcerpt);
  const ended = notification.clearedAt ? ui("已结束") : notification.archivedAt ? ui("已归档") : '';
  const appearance = notificationAppearance(notification);
  const icon = <NotificationIcon item={notification} size={13} />;
  return <div className={`activity-done-row notification-row notification-${appearance.tone} ${isUnread ? "unread" : "read"}`}>
    <button type="button" onClick={onOpen}>
      {icon}
      <span className="activity-done-copy"><strong>{notification.title}{count !== undefined && count > 1 && <em>{ui.rich("{p0} 次", { p0: count })}</em>}{isUnread && <i className="activity-unread" aria-label={ui("未读")} />}</strong><small>{[notificationSourceLabel(notification), appearance.tone === 'info' ? '' : appearance.label, ended, excerpt].filter(Boolean).join(' · ')}</small></span>
      <time>{relativeTime(notification.occurredAt ?? notification.createdAt)}</time><ChevronRight size={13} />
    </button>
  </div>;
});

export function notificationKindLabel(kind: NotificationSummary["kind"]) {
  return kind === 'action' ? ui('需要处理') : ui('告知');
}

export function notificationActionLabel(item: NotificationSummary): string {
  if (item.target?.type === 'file') return ui("复制文件路径");
  if (item.target?.type === 'connection') return ui("查看交接");
  if (item.target?.type === 'conversation' || item.sessionId) return ui("打开对话");
  if (item.target?.type === 'execution') return ui("查看执行");
  return item.target?.type === 'note' || item.noteId ? ui("查看便笺") : ui("查看通知");
}

import { LoaderCircle } from "lucide-react";
import { Button } from "@realiz3r/worka-ui";
import { useHostLocale } from './locales';
import { ui } from './ui-copy';
import { displayDesktopName } from './DesktopIdentity';
import { useWorkbenchRpc } from './connection-context';
import { ChevronLeft, CopyPlus, GitBranch, Plus, RefreshCw, Store } from 'lucide-react';
import { useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import ReactMarkdown, { defaultUrlTransform } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { NoteIcon } from '../../sdk/react/src/note-icon';
import { LibraryItem } from './LibraryItem';
import { DesktopImportAuthorization } from './DesktopImportAuthorization';
import type { MarketEntry } from '../market/catalog';
import { marketEntryText } from '../market/presentation';
import type { MarketInstance, MarketLinkChoice, MarketView, NoteImportJob, NoteImportPreview, DesktopMarketPreview } from '../market/types';
import type { UpdateView } from '../updates/types';
import { updateRows } from '../updates/rows';
import { ResourceClientContext } from './runtime-contexts';
import { useResourceValue } from './use-resource-value';
import { escapeLayer, useEscapeBack } from './use-escape-back';
import { ExternalAnchor } from './ExternalAnchor';
import { ProviderPlanList } from './ProviderPlanList';
import { FeedbackNotice } from './FeedbackNotice';
import { PanelEmpty, StatusBadge } from './PanelChrome';
import { errorMessage, relativeTime } from './view-model';
import { refreshMascotPacks } from './mascot-packs';
import { BuiltinMascotDetail, MascotDetail } from './MascotDetail';
import { MascotPreview } from './MascotAppearanceSettings';
import { useMascotCatalog } from './mascot-packs';
import { useSetMascotAppearance, useMascotAppearance } from './mascot-preference';
import type { NoteIcon as NoteIconValue } from '@dsh-workbench/runtime/internal';
import { MarketAppIcon } from './MarketAppIcon';
import type { MascotPackListing } from '../shared/mascot/pack';

/** The store's pages: the curated front page, one page per kind, and pending updates. */
export type MarketPage = 'discover' | 'note' | 'desktop' | 'mascot' | 'updates';
const PALETTES = ['primary', 'violet', 'teal', 'amber', 'rose'] as const;
const PAGE_TITLE: Record<Exclude<MarketPage, 'discover' | 'updates'>, () => string> = { note: () => ui("便笺"), desktop: () => ui("整套桌面"), mascot: () => ui("形象") };

/** A template or plugin that ships with Worka, listed in the store like any other note. */
export interface OfficialListing { id: string; title: string; pitch?: string; description?: string; icon?: NoteIconValue; kind: 'template' | 'plugin'; actions: string[]; busy: boolean; onGet(): void }

export function MarketPanel({ query, submitted = 0, localResults, localMatches = 0, desktopId, onOpen, onOpenSetup, onRestore, onImportDesktop, page = 'discover', officials, onPage, onPublishDesktop }: {
  /** The library's one search field: it filters the catalogue, and a pasted link offers to open that package. */
  query: string; submitted?: number; localResults?: ReactNode; localMatches?: number;
  page?: MarketPage; onPage?: (page: MarketPage) => void;
  /** Built-in templates and plugins, shown as official listings with their own detail page. */
  officials?: OfficialListing[];
  /** Opens publishing for the current desktop (the 整套桌面 page offers it while the shelf is empty). */
  onPublishDesktop?: () => void;
  onImportDesktop?: (source: string, review?: string, path?:string) => void;
  desktopId?: string; onOpen: (id: string) => void; onOpenSetup: (id: string) => void; onRestore: (id: string) => Promise<void>;
}) {
  const locale = useHostLocale();
  const rpc = useWorkbenchRpc();
  const host = useContext(ResourceClientContext);
  const catalog = useResourceValue<MarketView>(host, 'market.list', {});
  const imports = useResourceValue<NoteImportJob[]>(host, 'note.importStatus', desktopId ? { desktopId } : null);
  const updates = useResourceValue<UpdateView>(host, 'updates.get', {});
  const [selected, setSelected] = useState<MarketEntry>();
  const [preview, setPreview] = useState<NoteImportPreview>();
  const [desktopPreview, setDesktopPreview] = useState<DesktopMarketPreview>();
  const [mascotPack, setMascotPack] = useState<MascotPackListing>();
  const [mascotSource, setMascotSource] = useState<{ id: string; source: string; path?: string }>();
  const [linkChoices, setLinkChoices] = useState<{ source: string; commit: string; choices: MarketLinkChoice[] }>();
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [dismissed, setDismissed] = useState<string>();
  const [tag, setTag] = useState<string>();
  /** Mascot packs install straight from the listing; this remembers which ones did so here. */
  const [packs, setPacks] = useState<Record<string, 'installing' | 'installed'>>({});
  const request = useRef<{ previewId: string; desktopId: string; requestId: string; retry?: boolean; providerPlanHash?: string } | null>(null);
  const submitting = useRef(false);
  const inspection = useRef<AbortController | null>(null);
  const active = useRef(true);
  const entryButtons = useRef(new Map<string, HTMLButtonElement>());
  useEffect(() => { active.current = true; return () => { active.current = false; inspection.current?.abort(); }; }, []);
  const [official, setOfficial] = useState<string>();
  const [builtinBody, setBuiltinBody] = useState<string>();
  const mascots = useMascotCatalog();
  const myMascot = useMascotAppearance();
  const saveMascot = useSetMascotAppearance();
  const back = () => {
    const entryId = selected?.id ?? official ?? (builtinBody && `builtin:${builtinBody}`);
    setOfficial(undefined); setBuiltinBody(undefined);
    inspection.current?.abort(); setLoading(false); setPreview(undefined); setDesktopPreview(undefined); setMascotPack(undefined); setMascotSource(undefined); setLinkChoices(undefined); setSelected(undefined); request.current = null;
    requestAnimationFrame(() => { if (active.current && entryId) entryButtons.current.get(entryId)?.focus({ preventScroll: true }); });
  };
  useEscapeBack(!!preview || !!desktopPreview || !!mascotPack || !!linkChoices || !!selected || !!official || !!builtinBody || loading, escapeLayer.panel + 0.1, back);
  const report = (cause: unknown) => { if (active.current) setError(errorMessage(cause)); };
  const inspect = async (address: string, entry?: MarketEntry, choicePath?: string) => {
    inspection.current?.abort();
    const controller = inspection.current = new AbortController();
    setSelected(entry); setPreview(undefined); setDesktopPreview(undefined); setMascotPack(undefined); setMascotSource(undefined); setLinkChoices(undefined); setLoading(true); setError(undefined); request.current = null;
    try {
      if (entry?.kind === 'mascot') {
        // Fetched into a preview folder and drawn in its own sandbox; nothing is installed yet.
        const next = await rpc('mascot.packs.preview', { source: address, ...(entry.path ? { path: entry.path } : {}) }, { signal: controller.signal });
        if (!controller.signal.aborted) { setMascotPack(next); setMascotSource({ id: entry.id, source: address, ...(entry.path ? { path: entry.path } : {}) }); }
      } else if (entry?.kind === 'desktop') {
        const next = await rpc('market.previewDesktop', {source: address, ...(entry?.path ? {path: entry.path} : {})}, {signal: controller.signal});
        if (!controller.signal.aborted) setDesktopPreview(next);
      } else if (entry) {
        const next = await rpc('note.importPreview', { source: address, ...(entry.path ? {path: entry.path} : {}) }, { signal: controller.signal });
        if (!controller.signal.aborted) setPreview(next);
      } else {
        const resolved = await rpc('market.inspectLink', { source: address, ...(choicePath ? { path: choicePath } : {}) }, { signal: controller.signal });
        if (controller.signal.aborted) return;
        if (resolved.kind === 'note') setPreview(resolved.preview);
        else if (resolved.kind === 'desktop') setDesktopPreview(resolved.preview);
        else if (resolved.kind === 'mascot') {
          setMascotPack(resolved.pack);
          setMascotSource({ id: `link:${resolved.pack.manifest.id}`, source: resolved.source, ...(resolved.path ? { path: resolved.path } : {}) });
        } else {
          setLinkChoices(resolved);
        }
      }
    } catch (cause) { if (!controller.signal.aborted) report(cause); }
    finally { if (!controller.signal.aborted && active.current) setLoading(false); }
  };
  const installPack = async (target: { id: string; source: string; path?: string }, reviewed?: MascotPackListing) => {
    if (packs[target.id] === 'installing') return;
    setPacks(current => ({ ...current, [target.id]: 'installing' })); setError(undefined);
    try {
      await rpc('mascot.packs.installFromMarket', {
        source: target.source,
        ...(target.path ? { path: target.path } : {}),
        ...(reviewed?.origin?.commit ? { expectedCommit: reviewed.origin.commit } : {}),
        ...(reviewed?.hash ? { expectedHash: reviewed.hash } : {}),
      });
      void refreshMascotPacks();
      if (active.current) setPacks(current => ({ ...current, [target.id]: 'installed' }));
    } catch (cause) {
      if (active.current) setPacks(current => { const next = { ...current }; delete next[target.id]; return next; });
      report(cause);
    }
  };
  const refresh = async () => {
    setRefreshing(true); setDismissed(undefined);
    try { await rpc('market.list', { refresh: true }); } catch (cause) { report(cause); }
    finally { if (active.current) setRefreshing(false); }
  };
  const install = async (job?: NoteImportJob) => {
    if (submitting.current || (!job && (!preview || !desktopId))) return;
    submitting.current = true; setBusy(true); setError(undefined);
    try {
      const reviewedHash = job ? request.current?.requestId === job.requestId ? request.current.providerPlanHash : job.providerPlanHash : preview?.providerPlanHash;
      if (reviewedHash) {
        const next = await rpc('note.importPreview', {source: job?.source ?? preview!.source, previewId: job?.previewId ?? preview!.id});
        if (!active.current) return;
        if (job || next.providerPlanHash !== reviewedHash) { setSelected(undefined); setDesktopPreview(undefined); setPreview(next); }
        if (next.providerPlanHash !== reviewedHash) {
          request.current = job ? { previewId: next.id, desktopId: job.desktopId, requestId: job.requestId, retry: true, providerPlanHash: next.providerPlanHash } : null;
          setError(ui('依赖安装计划已变化，请查看详情后再次确认添加'));
          return;
        }
      }
      if (!job) request.current ??= { previewId: preview!.id, desktopId: desktopId!, requestId: crypto.randomUUID(), providerPlanHash: preview!.providerPlanHash };
      await rpc('note.import', job ? { previewId: job.previewId, desktopId: job.desktopId, requestId: job.requestId, retry: true, providerPlanHash: reviewedHash } : request.current!);
      request.current = null;
    } catch (cause) { report(cause); }
    finally { submitting.current = false; if (active.current) setBusy(false); }
  };
  const view = catalog.value;
  const updateItems = updateRows(updates.value).map(item => ({...item, queueId: item.id}));
  const updateOf = (noteId: string): { state: 'available' | 'running' | 'failed'; error?: string } | undefined => {
    const item = updateItems.find(item => item.id === noteId);
    if (!item) return;
    if (['queued', 'updating'].includes(item.status)) return { state: 'running' };
    if (['failed', 'interrupted'].includes(item.status)) return { state: 'failed', error: item.error };
    return ['available', 'diverged', 'paused'].includes(item.status) ? { state: 'available' } : undefined;
  };
  const update = async (noteId: string, instance: MarketInstance) => {
    const id = updateItems.find(item => item.id === noteId)?.queueId ?? noteId;
    try { await rpc('updates.enqueue', { ids: [id], ...(instance.desktopId ? { desktopId: instance.desktopId } : {}) }); } catch (cause) { report(cause); }
  };
  // A pasted link offers to open that package instead of filtering.
  const link = /^https?:\/\/\S+$/i.test(query.trim()) ? query.trim() : undefined;
  const matches = (entry: MarketEntry) => {
    const copy = marketEntryText(entry, locale);
    return query.trim().toLocaleLowerCase().split(/\s+/).every(term => `${copy.name} ${copy.description} ${entry.name} ${entry.author} ${entry.description} ${entry.tags.join(' ')}`.toLocaleLowerCase().includes(term));
  };
  const entries = link ? [] : (view?.entries ?? []).filter(matches);
  // Enter in the search field (a new `submitted` count) opens a pasted link.
  const lastSubmit = useRef(submitted);
  useEffect(() => { if (submitted !== lastSubmit.current) { lastSubmit.current = submitted; if (link) void inspect(link); } });
  const byId = new Map((view?.instances ?? []).map(instance => [instance.noteId, instance]));
  const jobs = (imports.value ?? []).filter(job => job.status !== 'completed' || !!job.noteId && byId.has(job.noteId));
  const pendingSource = (address: string, path?:string) => jobs.some(job => job.source === address && job.path === path && job.status === 'running');
  const instances = (repository: string, path: string) => (view?.instances ?? []).filter(note => note.source === repository && note.path === path);
  const openInstance = async (instance: MarketInstance, setup = false) => {
    try { if (instance.archived) await onRestore(instance.noteId); (setup ? onOpenSetup : onOpen)(instance.noteId); } catch (cause) { report(cause); }
  };
  const renderInstances = (rows: MarketInstance[]) => rows.length ? <section className="market-instances" aria-label={ui("已有便笺")}>
    <h4 className="market-label">{ui.rich("已在你的桌面 · {p0}", { p0: rows.length })}</h4>
    {rows.map(note => <div className="market-instance" key={note.noteId}>
      <span className="market-instance-icon"><NoteIcon icon={note.icon ?? undefined} size={18} /></span>
      <span className="market-instance-copy"><strong>{note.name}</strong><small>{displayDesktopName(note.desktopName)}{note.archived ? ui(" · 已收起") : ''}{note.desktopArchived ? ui(" · 桌面已归档") : ''}</small>{updateOf(note.noteId)?.error && <small className="market-error">{ui.known(updateOf(note.noteId)!.error!)}</small>}</span>
      {(() => {
        const pending = updateOf(note.noteId);
        if (pending?.state === 'running') return <span className="market-instance-update" role="status"><LoaderCircle size={16} className="animate-spin" />{ui("正在更新")}</span>;
        if (pending) return <Button className="market-instance-action" size="sm" variant="secondary" disabled={note.desktopArchived} onClick={() => void update(note.noteId, note)}>{pending.state === 'failed' ? ui("重试更新") : ui("更新到新版")}</Button>;
        return null;
      })()}
      <Button className="market-instance-action" size="sm" variant="ghost" disabled={note.desktopArchived} onClick={() => void openInstance(note)}>{note.archived ? ui("放回并打开") : ui("打开")}</Button>
    </div>)}
  </section> : null;
  const renderJob = (job: NoteImportJob) => {
    const instance = job.noteId ? byId.get(job.noteId) : undefined;
    const paused = instance?.followingPaused ?? job.followingPaused;
    const setup = paused || job.needsSetup;
    return <div className="market-job" data-status={job.status} key={job.requestId}>
      <span className="market-job-icon">{job.status === 'running' ? <LoaderCircle size={16} className="animate-spin" /> : instance ? <NoteIcon icon={instance.icon ?? undefined} size={18} /> : <Store size={16} />}</span>
      <div className="market-job-copy"><strong className="market-job-title">{instance?.name ?? job.name}</strong><p role="status">{job.status === 'completed' ? paused ? ui("已添加，自动运行已暂停") : ui("已添加{p0}", { p0: instance?.archived ? ui(" · 已收起") : '' }) : ui.known(job.stage)}</p>{job.error && <p className="market-error">{job.error}</p>}</div>
      {['failed', 'interrupted'].includes(job.status) && <Button size="sm" variant="secondary" disabled={busy} onClick={() => void install(job)}>{ui.rich("重试")}</Button>}
      {job.status === 'completed' && instance && <Button size="sm" variant="default" disabled={instance.desktopArchived} onClick={() => void openInstance(instance, setup)}>{setup ? (instance.archived ? ui("放回并设置") : ui("开始使用")) : (instance.archived ? ui("放回并打开") : ui("打开"))}</Button>}
    </div>;
  };
  const officialEntry = officials?.find(item => item.id === official);
  const detail = !!selected || !!preview || !!desktopPreview || !!mascotPack || !!linkChoices || !!officialEntry || !!builtinBody || loading;
  const searching = query.trim().length > 0;
  const authorization = view?.authorization && <DesktopImportAuthorization authorizations={[view.authorization]} />;
  const notice = error ?? catalog.error ?? imports.error ?? view?.error;
  const related = preview ? instances(preview.origin.repository, preview.origin.template) : [];
  const providerChanges = preview?.providerPlan?.filter(plan => plan.action !== 'reuse') ?? [];
  const icon = preview?.icon ?? selected?.icon;
  const selectedText = selected ? marketEntryText(selected, locale) : undefined;
  const description = selectedText?.description ?? preview?.scenarios ?? (mascotPack && (mascotPack.manifest.bodies[0]?.description ?? mascotPack.manifest.eyes[0]?.description));
  const name = linkChoices ? ui("选择要打开的作品") : selectedText?.name ?? desktopPreview?.name ?? preview?.name ?? mascotPack?.manifest.name ?? ui("读取便笺");
  const screenshots = selected?.screenshots ?? [];
  const running = jobs.filter(job => job.status !== 'completed');
  const finished = jobs.filter(job => job.status === 'completed').slice(0, 3);
  const product = desktopPreview ?? preview;
  const author = selected?.author ?? (product ? new URL(product.origin.repository).pathname.slice(1) : '');
  const readme = product?.readme && <div className="market-readme"><h4 className="market-label">{ui.rich("说明")}</h4><ReactMarkdown remarkPlugins={[remarkGfm]} urlTransform={url => {
    const safe = defaultUrlTransform(url);
    if (!safe || !product) return '';
    const directory = product.origin.template === '.' ? '' : `${product.origin.template}/`;
    return new URL(safe, `${product.origin.repository}/blob/${product.origin.commit}/${directory}README.md`).href;
  }} components={{ a: ExternalAnchor, img: ({ alt }) => <span>{alt}</span> }}>{product.readme}</ReactMarkdown></div>;

  const entryRef = (id: string) => (button: HTMLButtonElement | null) => { if (button) entryButtons.current.set(id, button); else entryButtons.current.delete(id); };
  const entryMeta = (entry: MarketEntry) => <><span>{entry.author}</span><span>{entry.kind === 'desktop' ? ui("桌面") : entry.kind === 'mascot' ? ui("形象") : ui("便笺")}</span>{entry.tags.slice(0, 2).map(tag => <span key={tag}>{tag}</span>)}</>;
  /** The lockup's one action: open what is already here, update it, or get it (which opens the reviewed detail). */
  const entryAction = (entry: MarketEntry, copy: { name: string }) => {
    if (entry.kind === 'mascot') {
      const state = packs[entry.id];
      return <Button className="library-item-action" size="sm" variant="secondary" aria-label={ui("安装形象 {p0}", { p0: copy.name })} disabled={!!state}
        onClick={() => void installPack({ id: entry.id, source: entry.repository, ...(entry.path ? { path: entry.path } : {}) })}>{state === 'installed' ? ui("已安装") : state === 'installing' ? ui("正在安装") : ui("安装")}</Button>;
    }
    const owned = entry.kind === 'desktop' ? [] : instances(entry.repository, entry.path);
    const outdated = owned.find(instance => updateOf(instance.noteId)?.state === 'available' && !instance.desktopArchived);
    const usable = owned.filter(instance => !instance.desktopArchived);
    const here = usable.find(instance => instance.desktopId === desktopId) ?? usable[0];
    if (outdated) return <Button className="library-item-action" size="sm" variant="secondary" aria-label={ui("更新到新版")} onClick={() => void update(outdated.noteId, outdated)}>{ui("更新（单项）")}</Button>;
    if (here) return <Button className="library-item-action" size="sm" variant="secondary" aria-label={ui("查看 {p0}", { p0: copy.name })} onClick={() => void openInstance(here)}>{here.archived ? ui("放回并打开") : ui("打开")}</Button>;
    return <Button className="library-item-action" size="sm" variant="secondary" aria-label={ui("获取 {p0}", { p0: copy.name })} onClick={() => void inspect(entry.repository, entry)}>{ui("获取")}</Button>;
  };
  const entryItem = (entry: MarketEntry) => {
    const copy = marketEntryText(entry, locale);
    const added = entry.kind !== 'note' ? 0 : instances(entry.repository, entry.path).length;
    return <LibraryItem key={entry.id} className="market-entry" icon={<MarketAppIcon id={entry.id} name={copy.name} icon={entry.icon} />} title={copy.name} description={copy.description} meta={entryMeta(entry)}
      badge={added > 1 ? <StatusBadge tone="success">{ui.rich("已添加{p0}", { p0: ` ${added}` })}</StatusBadge> : undefined}
      onOpen={() => void inspect(entry.repository, entry)} openLabel={ui("查看 {p0}", { p0: copy.name })} openRef={entryRef(entry.id)} selected={selected?.id === entry.id} action={entryAction(entry, copy)} />;
  };
  const shelf = (key: string, label: string | undefined, rows: MarketEntry[], more?: MarketPage) => rows.length ? <section key={key} className="library-group" aria-label={label}>
    {label && <h3><span>{label}</span>{more && onPage ? <button type="button" className="market-more" onClick={() => onPage(more)}>{ui("查看全部")}</button> : <em>{rows.length}</em>}</h3>}
    <div className="library-items">{rows.map(entryItem)}</div>
  </section> : null;
  /** Big tiles for kinds that are picked by look (mascots) or by their contents (desktops). */
  const tile = (entry: MarketEntry) => {
    const copy = marketEntryText(entry, locale);
    return <article className="market-tile" key={entry.id} data-kind={entry.kind}>
      <button type="button" ref={entryRef(entry.id)} className="market-tile-stage" aria-label={ui("查看 {p0}", { p0: copy.name })}
        onClick={() => void inspect(entry.repository, entry)}>
        <MarketAppIcon id={entry.id} name={copy.name} icon={entry.icon} size="lg" />
      </button>
      <div className="market-tile-foot">
        <span className="library-item-copy"><span className="library-item-title"><strong>{copy.name}</strong></span><small className="library-item-meta"><span>{entry.author}</span></small></span>
        <div className="library-item-actions">{entryAction(entry, copy)}</div>
      </div>
    </article>;
  };
  const tiles = (key: string, label: string, rows: MarketEntry[], more?: MarketPage) => rows.length ? <section key={key} className="library-group" aria-label={label}>
    <h3><span>{label}</span>{more && onPage ? <button type="button" className="market-more" onClick={() => onPage(more)}>{ui("查看全部")}</button> : <em>{rows.length}</em>}</h3>
    <div className="market-tiles">{rows.map(tile)}</div>
  </section> : null;
  /** The curator's picks, numbered in catalog order, two columns like a store chart. */
  const picks = (key: string, label: string, rows: MarketEntry[], more?: MarketPage) => rows.length ? <section key={key} className="library-group" aria-label={label}>
    <h3><span>{label}</span>{more && onPage && <button type="button" className="market-more" onClick={() => onPage(more)}>{ui("查看全部")}</button>}</h3>
    <ol className="market-picks">{rows.map(entry => {
      const copy = marketEntryText(entry, locale);
      return <li key={entry.id} className="market-pick market-entry">
        <button type="button" ref={entryRef(entry.id)} className="market-pick-open library-item-open" aria-label={ui("查看 {p0}", { p0: copy.name })} onClick={() => void inspect(entry.repository, entry)}>
          <MarketAppIcon id={entry.id} name={copy.name} icon={entry.icon} />
          <span className="library-item-copy"><span className="library-item-title"><strong>{copy.name}</strong></span><span className="library-item-desc">{copy.description}</span><small className="library-item-meta">{entryMeta(entry)}</small></span>
        </button>
        <div className="library-item-actions">{entryAction(entry, copy)}</div>
      </li>;
    })}</ol>
  </section> : null;
  const skeleton = catalog.loading && !view && <div className="library-items" aria-busy="true" role="status" aria-label={ui("正在读取市场")}>{[0, 1, 2, 3].map(index => <div key={index} className="library-item is-skeleton"><i /><span><b /><span /></span></div>)}</div>;
  const officialRow = (item: OfficialListing) => <LibraryItem key={item.id} className="market-entry" icon={<MarketAppIcon id={item.id} name={item.title} icon={item.icon} />}
    title={item.title} description={item.pitch ?? item.description} badge={<StatusBadge tone="accent">{ui("官方")}</StatusBadge>}
    meta={<><span>Worka</span><span>{item.kind === 'plugin' ? ui("插件") : ui("便笺")}</span></>}
    onOpen={() => setOfficial(item.id)} openLabel={ui("查看 {p0}", { p0: item.title })} openRef={entryRef(item.id)}
    action={<Button className="library-item-action" size="sm" variant="secondary" disabled={item.busy} aria-label={ui("从模板新建：{p0}", { p0: item.title })} onClick={item.onGet}>{item.busy ? <LoaderCircle size={14} className="animate-spin" /> : null}{ui("获取")}</Button>} />;
  const officialShelf = (label = ui("Worka 官方")) => officials?.length ? <section key="officials" className="library-group" aria-label={label}>
    <h3><span>{label}</span><em>{officials.length}</em></h3>
    <div className="library-items">{officials.map(officialRow)}</div>
  </section> : null;
  // Story cards scroll on their own every few seconds, like a store front; hovering or reduced motion holds them.
  const storyRail = useRef<HTMLDivElement>(null);
  const storyHover = useRef(false);
  const [story, setStory] = useState(0);
  const showStory = (index: number) => {
    const rail = storyRail.current, card = rail?.children[index] as HTMLElement | undefined;
    if (rail && card) rail.scrollTo({ left: card.offsetLeft - rail.offsetLeft, behavior: 'smooth' });
  };
  const storyScrolled = () => {
    const rail = storyRail.current;
    if (!rail || !rail.children.length) return;
    const width = (rail.children[0] as HTMLElement).offsetWidth || 1;
    setStory(Math.round(rail.scrollLeft / width));
  };
  useEffect(() => {
    if (page !== 'discover' || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const timer = setInterval(() => {
      const rail = storyRail.current;
      if (!rail || storyHover.current || rail.scrollWidth <= rail.clientWidth + 4) return;
      const atEnd = rail.scrollLeft + rail.clientWidth >= rail.scrollWidth - 4;
      showStory(atEnd ? 0 : story + 1);
    }, 6000);
    return () => clearInterval(timer);
  });
  /** The front page keeps the curator's order: stories first, then a few of each kind. */
  const discover = () => {
    const ordered = [...entries].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
    const told = ordered.filter(entry => entry.story);
    const stories = (told.length ? told : ordered.length >= 3 ? ordered.filter(entry => entry.kind !== 'mascot') : []).slice(0, 5);
    const rest = ordered.filter(entry => !stories.includes(entry));
    return <>
      {stories.length > 0 && <div className="market-stories" role="list" aria-label={ui("精选")} ref={storyRail} onScroll={storyScrolled}
        onPointerEnter={() => { storyHover.current = true; }} onPointerLeave={() => { storyHover.current = false; }}>
        {stories.map((entry, index) => {
          const copy = marketEntryText(entry, locale);
          return <button type="button" role="listitem" key={entry.id} ref={entryRef(entry.id)} className="market-story" data-palette={PALETTES[index % PALETTES.length]}
            aria-label={ui("查看 {p0}", { p0: copy.name })} onClick={() => void inspect(entry.repository, entry)}>
            <span className="market-story-art"><MarketAppIcon id={entry.id} name={copy.name} icon={entry.icon} size="xl" /></span>
            <small>{entry.kind === 'desktop' ? ui("整套桌面") : entry.kind === 'mascot' ? ui("新形象") : ui("精选便笺")}</small>
            <strong>{entry.story?.title ?? copy.name}</strong>
            <span>{entry.story?.text ?? copy.description}</span>
          </button>;
        })}
      </div>}
      {stories.length > 1 && <div className="market-story-dots">{stories.map((entry, index) => <button key={entry.id} type="button" aria-label={ui("第 {p0} 张", { p0: index + 1 })} aria-current={index === story} onClick={() => showStory(index)} />)}</div>}
      {picks('note', ui("精选便笺"), rest.filter(entry => entry.kind === 'note').slice(0, 6), 'note')}
      {tiles('mascot', ui("新上架形象"), rest.filter(entry => entry.kind === 'mascot').slice(0, 4), 'mascot')}
      {tiles('desktop', ui("整套桌面"), rest.filter(entry => entry.kind === 'desktop').slice(0, 4), 'desktop')}
      {officialShelf()}
    </>;
  };
  /** Worka's own bodies as official mascot tiles, each wearing the person's current eyes. */
  const builtinMascots = () => {
    const bodies = mascots.bodies.filter(item => !item.pack);
    return <section key="builtin-mascots" className="library-group" aria-label={ui("Worka 官方")}>
      <h3><span>{ui("Worka 官方")}</span><em>{bodies.length}</em></h3>
      <div className="market-tiles">{bodies.map(body => <article key={body.id} className="market-tile" data-kind="mascot">
        <button type="button" ref={entryRef(`builtin:${body.id}`)} className="market-tile-stage" aria-label={ui("查看 {p0}", { p0: ui.known(body.label) })} onClick={() => setBuiltinBody(body.id)}>
          <MascotPreview appearance={{ bodyId: body.id, eyesId: myMascot.eyesId }} resolver={mascots.resolver} />
        </button>
        <div className="market-tile-foot">
          <span className="library-item-copy"><span className="library-item-title"><strong>{ui.known(body.label)}</strong>{myMascot.bodyId === body.id && <StatusBadge tone="success">{ui("在用")}</StatusBadge>}</span><small className="library-item-meta"><span>{ui.known(body.description)}</span></small></span>
        </div>
      </article>)}</div>
    </section>;
  };
  /** One kind's whole shelf, narrowed by the tags its listings actually use. */
  const category = (kind: Exclude<MarketPage, 'discover' | 'updates'>) => {
    const all = entries.filter(entry => entry.kind === kind);
    const counts = new Map<string, number>();
    for (const entry of all) for (const label of entry.tags) counts.set(label, (counts.get(label) ?? 0) + 1);
    const tags = [...counts].filter(([, count]) => count > 1 || counts.size <= 6).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([label]) => label);
    const shown = tag && tags.includes(tag) ? all.filter(entry => entry.tags.includes(tag)) : all;
    return <>
      {tags.length > 1 && <div className="library-filters market-tags" role="group" aria-label={ui("标签")}>
        <button aria-pressed={!tag || !tags.includes(tag)} onClick={() => setTag(undefined)}>{ui("全部")}</button>
        {tags.map(label => <button key={label} aria-pressed={tag === label} onClick={() => setTag(label)}>{label}</button>)}
      </div>}
      {kind === 'note' && !tag && officialShelf()}
      {kind === 'mascot' && !tag && builtinMascots()}
      {kind === 'note' ? shelf('community', officials?.length ? ui("社区") : undefined, shown) : tiles(kind, ui("社区"), shown)}
      {!all.length && !catalog.loading && kind === 'desktop' && <div className="library-empty">
        <PanelEmpty icon={<Store size={22} />} title={ui("社区还没有整套桌面")} body={ui("一套桌面会把几张便笺和它们的连线一起装好。把你常用的这一套发布出来，别人就能一次装好。")} />
        {onPublishDesktop && <Button variant="default" onClick={onPublishDesktop}>{ui("发布这张桌面")}</Button>}
      </div>}
      {!all.length && !catalog.loading && kind === 'mascot' && <p className="market-caption">{ui("社区还没有上架形象。可以让 Agent 在「形象工坊」里帮你做一个，再发布到这里。")}</p>}
    </>;
  };
  const updatesPage = () => {
    const rows = updateItems.filter(item => item.kind === 'note' || item.kind === 'mascot');
    if (!rows.length) return <PanelEmpty icon={<RefreshCw size={20} />} title={ui("都是最新的")} body={ui("从市场获取的便笺有新版本时会出现在这里。")} />;
    return <div className="library-items">{rows.map(item => {
      const pending = updateOf(item.id), instance = byId.get(item.id);
      return <LibraryItem key={item.id} icon={<NoteIcon icon={item.icon ?? instance?.icon ?? undefined} size={24} />} title={item.name}
        description={item.error ? ui.known(item.error) : instance ? displayDesktopName(instance.desktopName) : undefined}
        onOpen={instance ? () => void openInstance(instance) : undefined} openLabel={ui("查看 {p0}", { p0: item.name })}
        action={pending?.state === 'running' ? <span className="market-instance-update" role="status"><LoaderCircle size={16} className="animate-spin" />{ui("正在更新")}</span>
          : <Button className="library-item-action" size="sm" variant="secondary" onClick={() => void rpc('updates.enqueue', { ids: [item.queueId], ...(desktopId ? { desktopId } : {}) }).catch(report)}>{pending?.state === 'failed' ? ui("重试更新") : ui("更新")}</Button>} />;
    })}</div>;
  };
  const heading = searching ? ui("搜索结果") : page === 'discover' ? ui("发现") : page === 'updates' ? ui("更新") : PAGE_TITLE[page]();
  const subheading = searching ? undefined : page === 'updates' ? undefined
    : view?.fetchedAt ? ui("社区目录 · 更新于 {p0}", { p0: relativeTime(new Date(view.fetchedAt).toISOString()) }) : ui("来自 worka-market 社区目录");
  const nothingFound = searching && !link && !entries.length && !localMatches && !catalog.loading;

  return <div className={`market${detail ? ' has-detail' : ''}`}>
    {officialEntry ? <section className="market-detail overflow-auto" aria-label={ui("{p0} 详情", { p0: officialEntry.title })}>
      <div className="market-detail-inner">
        <div className="market-detail-bar"><Button variant="ghost" size="sm" onClick={back}><ChevronLeft size={16} />{ui("返回市场")}</Button></div>
        <header className="market-hero">
          <MarketAppIcon id={officialEntry.id} name={officialEntry.title} icon={officialEntry.icon} size="xl" />
          <div className="market-hero-copy">
            <h3>{officialEntry.title} <StatusBadge tone="accent">{ui("官方")}</StatusBadge></h3>
            {officialEntry.pitch && <p className="market-hero-sub">{officialEntry.pitch}</p>}
            <p className="market-hero-meta">Worka</p>
            <div className="market-hero-actions"><Button className="market-install" variant="default" disabled={officialEntry.busy} onClick={officialEntry.onGet}>{officialEntry.busy ? <LoaderCircle size={16} className="animate-spin" /> : <Plus size={16} />}{ui("添加到当前桌面")}</Button></div>
          </div>
        </header>
        <dl className="market-facts">
          <div><dt>{ui("作者")}</dt><dd>Worka</dd></div>
          <div><dt>{ui("类型")}</dt><dd>{officialEntry.kind === 'plugin' ? ui("插件") : ui("便笺")}</dd></div>
          <div><dt>{ui("来源")}</dt><dd>{ui("随 Worka 内置")}</dd></div>
          {officialEntry.actions.length > 0 && <div><dt>{ui("动作")}</dt><dd>{officialEntry.actions.length}</dd></div>}
        </dl>
        {officialEntry.description && officialEntry.description !== officialEntry.pitch && <section className="market-section"><h4 className="market-label">{ui("说明")}</h4><p className="market-hero-sub">{officialEntry.description}</p></section>}
        {officialEntry.actions.length > 0 && <section className="market-section"><h4 className="market-label">{ui("能做什么")}</h4><ul className="market-note-list">{officialEntry.actions.map(action => <li key={action}>{action}</li>)}</ul></section>}
        {officials && officials.length > 1 && <section className="library-group" aria-label={ui("你可能也想要")}><h3><span>{ui("你可能也想要")}</span></h3><div className="library-items">{officials.filter(item => item.id !== officialEntry.id).slice(0, 4).map(officialRow)}</div></section>}
      </div>
    </section> : builtinBody ? <section className="market-detail overflow-auto" aria-label={ui("{p0} 详情", { p0: ui.known(mascots.bodies.find(item => item.id === builtinBody)?.label ?? builtinBody) })}>
      <div className="market-detail-inner">
        <div className="market-detail-bar"><Button variant="ghost" size="sm" onClick={back}><ChevronLeft size={16} />{ui("返回市场")}</Button></div>
        <header className="market-hero">
          <span className="market-app" data-size="xl" data-palette="primary" aria-hidden="true"><MascotPreview appearance={{ bodyId: builtinBody, eyesId: myMascot.eyesId }} resolver={mascots.resolver} /></span>
          <div className="market-hero-copy">
            <h3>{ui.known(mascots.bodies.find(item => item.id === builtinBody)?.label ?? builtinBody)} <StatusBadge tone="accent">{ui("官方")}</StatusBadge></h3>
            <p className="market-hero-sub">{ui.known(mascots.bodies.find(item => item.id === builtinBody)?.description ?? '')}</p>
            <p className="market-hero-meta">Worka</p>
          </div>
        </header>
        <BuiltinMascotDetail key={desktopId} bodyId={builtinBody} onUse={choice => {
          void saveMascot(choice).then(saved => {
            if (!active.current) return;
            if (!saved) { setError(ui('形象还没保存好，请再试一次。')); return; }
            setError(undefined); setBuiltinBody(undefined); onPage?.('mascot');
          });
        }} />
      </div>
    </section> : detail ? <section className="market-detail overflow-auto" aria-label={ui("{p0} 详情", { p0: name })}>
      <div className="market-detail-inner">
        <div className="market-detail-bar"><Button variant="ghost" size="sm" onClick={back}><ChevronLeft size={16} />{searching ? ui("返回搜索结果") : ui("返回市场")}</Button></div>
        {authorization}
        <header className="market-hero">
          <MarketAppIcon id={selected?.id ?? product?.source ?? name} name={name} icon={icon} size="xl" />
          <div className="market-hero-copy">
            <h3>{name}</h3>
            {description && <p className="market-hero-sub">{description}</p>}
            {author && <p className="market-hero-meta">{author}</p>}
            <div className="market-hero-actions">
              {preview && <Button className="market-install" variant="default" disabled={!desktopId || busy || pendingSource(preview.source,preview.path)} onClick={() => void install()}>{busy || pendingSource(preview.source,preview.path) ? <LoaderCircle size={16} className="animate-spin" /> : <Plus size={16} />}{pendingSource(preview.source,preview.path) ? ui("正在添加") : providerChanges.some(plan => plan.action === 'upgrade') ? ui('添加并更新依赖') : providerChanges.length ? ui('添加并安装依赖') : related.length ? ui("再添加一张") : ui("添加到当前桌面")}</Button>}
              {mascotSource && <Button className="market-install" variant="default" disabled={!!packs[mascotSource.id]} onClick={() => void installPack(mascotSource, mascotPack)}>{packs[mascotSource.id] === 'installed' ? ui("已安装") : packs[mascotSource.id] === 'installing' ? ui("正在安装") : ui("安装")}</Button>}
              {desktopPreview && <Button className="market-install" variant="default" disabled={!onImportDesktop} onClick={() => onImportDesktop?.(desktopPreview.requestedSource, desktopPreview.review, desktopPreview.path)}><CopyPlus size={16} />{ui("创建桌面")}</Button>}
            </div>
          </div>
        </header>
        {linkChoices && <section className="market-section" aria-label={ui("选择要打开的作品")}>
          <p className="market-caption">{ui("此仓库包含 {p0} 个作品，请选择一项预览。", { p0: linkChoices.choices.length })}</p>
          <div className="library-items">{linkChoices.choices.map(choice => {
            const kindText = choice.kind === 'desktop' ? ui("桌面") : choice.kind === 'mascot' ? ui("形象") : ui("便笺");
            return <LibraryItem key={`${choice.kind}:${choice.path}`} className="market-entry"
              icon={<MarketAppIcon id={`${choice.kind}:${choice.path}`} name={choice.name} />}
              title={choice.name}
              description={choice.description ?? choice.path}
              meta={<><span>{kindText}</span><span>{choice.path}</span>{choice.version && <span>v{choice.version}</span>}</>}
              onOpen={() => void inspect(choice.source, undefined, choice.choicePath)}
              openLabel={ui("查看 {p0}", { p0: choice.name })}
              action={<Button className="library-item-action" size="sm" variant="secondary" onClick={() => void inspect(choice.source, undefined, choice.choicePath)}>{ui("获取")}</Button>}
            />;
          })}</div>
        </section>}
        {mascotPack && <dl className="market-facts">
          <div><dt>{ui("版本")}</dt><dd>{mascotPack.manifest.version}</dd></div>
          <div><dt>{ui("类型")}</dt><dd>{ui("形象")}</dd></div>
          <div><dt>{ui("身体")}</dt><dd>{mascotPack.manifest.bodies.length}</dd></div>
          <div><dt>{ui("眼睛")}</dt><dd>{mascotPack.manifest.eyes.length}</dd></div>
        </dl>}
        {product && <dl className="market-facts">
          <div><dt>{ui("作者")}</dt><dd>{author}</dd></div>
          <div><dt>{ui("版本")}</dt><dd>{product.version ?? product.origin.ref}</dd></div>
          <div><dt>{ui("类型")}</dt><dd>{desktopPreview ? ui("桌面") : ui("便笺")}</dd></div>
          {desktopPreview && <div><dt>{ui("便笺")}</dt><dd>{desktopPreview.notes.length}</dd></div>}
          <div><dt>{ui("提交")}</dt><dd><code>{product.origin.commit.slice(0, 7)}</code></dd></div>
        </dl>}
        {product && screenshots.length > 0 && <h4 className="market-label market-shots-label">{ui("预览")}</h4>}
        {product && screenshots.length > 0 && <div className="market-shots">{screenshots.map(src => <img key={src} className="market-screenshot" src={src} alt={ui("{p0} 使用截图", { p0: name })} loading="lazy" onError={event => { event.currentTarget.hidden = true; }} />)}</div>}
        {loading && <div className="market-detail-loading" role="status"><LoaderCircle size={16} className="animate-spin" />{ui.rich("正在读取 GitHub 内容…")}</div>}
        {mascotPack && <MascotDetail pack={mascotPack} />}
        {!loading && !preview && !desktopPreview && !mascotPack && !linkChoices && <div className="market-detail-loading"><Button size="sm" variant="secondary" onClick={() => void inspect(selected?.repository ?? link ?? query.trim(), selected)}>{ui.rich("重新读取")}</Button></div>}
        {desktopPreview && <section className="market-section"><h4 className="market-label">{ui("包含 {p0} 个便笺", {p0: desktopPreview.notes.length})}</h4><ul className="market-note-list">{desktopPreview.notes.map(note => <li key={note.key}><span className="ui-tile" data-tone="neutral" aria-hidden="true"><NoteIcon size={15} /></span>{note.name}{note.version && <small> · {note.version}</small>}{note.error && <small>{note.error}</small>}</li>)}</ul>{desktopPreview.relations.length > 0 && <p className="market-caption">{ui("包含 {p0} 条连线", {p0: desktopPreview.relations.length})}</p>}{readme}<p className="market-source-link"><ExternalAnchor href={desktopPreview.source}>{ui("在 GitHub 查看源码")}</ExternalAnchor></p></section>}
        {preview && <>
          {jobs.filter(job => job.source === preview.source && job.path === preview.path).slice(0, 3).map(renderJob)}
          {renderInstances(related)}
          {!!preview.providerPlan?.length && <div className="market-section"><ProviderPlanList plan={preview.providerPlan} /></div>}
          {preview.requiredConfigKnown === false && <p className="market-description">{ui("加载发布的便笺后核对配置要求")}</p>}
          {preview.requiredConfig.length > 0 && <section className="market-section"><h4 className="market-label">{ui.rich("添加后需要配置")}</h4><div className="market-chips">{preview.requiredConfig.map(item => <StatusBadge key={item} tone="warning">{item}</StatusBadge>)}</div></section>}
          {preview.onboarding && <section className="market-section market-steps"><h4 className="market-label">{preview.onboarding.title}</h4>{preview.onboarding.description !== description && <p>{preview.onboarding.description}</p>}<ol>{preview.onboarding.steps.map((step, i) => <li key={i}>{step}</li>)}</ol></section>}
          {readme}
          <p className="market-source-link"><ExternalAnchor href={preview.source}>{ui.rich("在 GitHub 查看源码")}</ExternalAnchor></p>
        </>}
        {(preview || desktopPreview || mascotPack) && selected && shelf('related', ui("你可能也想要"), (view?.entries ?? []).filter(entry => entry.kind === selected.kind && entry.id !== selected.id).slice(0, 4))}
      </div>
    </section> : <div className="market-gallery library-scroll overflow-auto">
      <header className="library-page-head">
        <div><h2>{heading}</h2>{subheading && <p>{subheading}</p>}</div>
        {!searching && page !== 'updates' && <button type="button" className="icon-button" aria-label={ui("刷新市场")} title={ui("刷新市场")} disabled={refreshing || view?.refreshing} onClick={() => void refresh()}>{refreshing || view?.refreshing ? <LoaderCircle size={16} className="animate-spin" /> : <RefreshCw size={16} />}</button>}
      </header>
      {authorization}
      {running.length > 0 && <div className="market-jobs">{running.map(renderJob)}</div>}
      {link && <Button variant="ghost" className="market-link-row" onClick={() => void inspect(link)}><span className="ui-tile" data-tone="neutral"><GitBranch size={16} /></span><span className="market-link-copy"><strong>{ui.rich("从这个链接打开作品")}</strong><small>{link}</small></span><kbd className="ui-kbd" aria-hidden="true">↵</kbd></Button>}
      {localResults}
      {skeleton}
      {searching ? shelf('store', ui("市场"), entries) : page === 'discover' ? discover() : page === 'updates' ? updatesPage() : category(page)}
      {nothingFound && <PanelEmpty icon={<Store size={22} />} title={ui("没有找到相关内容")} body={ui("换个关键词，或粘贴 GitHub 链接。")} />}
      {!searching && page !== 'updates' && !entries.length && !catalog.loading && !(page === 'note' && officials?.length) && <PanelEmpty icon={<Store size={22} />} title={view?.error ? ui("市场暂时无法读取") : ui("市场还没有商品")} body={ui("可以刷新重试，或粘贴 GitHub 链接添加。")} />}
      {finished.length > 0 && (page === 'note' || page === 'discover' || searching) && <div className="market-jobs">{finished.map(renderJob)}</div>}
    </div>}
    {notice && notice !== dismissed && <div className="workbench-feedback"><FeedbackNotice tone="warning" message={notice} onClose={() => { setDismissed(notice); setError(undefined); }} /></div>}
  </div>;
}

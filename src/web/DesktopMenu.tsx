import { downloadDesktopArchive, importDesktopArchive, stageDesktopArchive, DesktopArchiveImportError } from './desktop-archive-import';
import { deviceId } from './api';
import { WorkbenchApiError } from './api-error';
import { Button } from '@realiz3r/worka-ui/components/ui/button';
import { Checkbox } from '@realiz3r/worka-ui/components/ui/checkbox';
import { Input } from '@realiz3r/worka-ui/components/ui/input';
import { Label } from '@realiz3r/worka-ui/components/ui/label';
import { DesktopSourceLocation } from "./DesktopSourceLocation";
import { DesktopIcon, DesktopMonogram, displayDesktopName } from "./DesktopIdentity";
export { DesktopMonogram } from "./DesktopIdentity";
import { ui, uiLocale } from './ui-copy';
import { useHostLocale } from './locales';
import { ResourceClient } from './resource-client';
import { useConnectedShell } from './connected-shell-context';
import { useWorkbenchClient, useWorkbenchRpc } from './connection-context';
import { ConnectedDesktopPanel, ConnectedDesktopManager, ConnectionChoices, NewDesktopLocationSelector } from './connection-views';
import { DesktopImportCard } from './DesktopImportCard';
import { needsNoteSetup } from './note-initialization-state';
import { DesktopSetup } from './DesktopSetup';
import { StatusBadge } from './PanelChrome';
import { ResourceClientContext } from './runtime-contexts';
import { useResourceValue } from './use-resource-value';
import type { NoteReadiness } from '@dsh-workbench/runtime/internal';
import { useEscapeBack, escapeLayer } from "./use-escape-back";
import { Suspense, useContext, useEffect, useId, useMemo, useRef, useState } from "react";
import { Archive, ArrowLeft, ArrowRight, Check, ChevronDown, ChevronRight, Download, FolderArchive, GitBranch, LoaderCircle, Monitor, Plus, Settings2, Sparkles, Upload, X } from "lucide-react";
import { createPortal } from "react-dom";
import { errorMessage, failureMessage } from "./view-model";
import type { DesktopRecord } from "../core/types";
import type { DesktopImportResult, DesktopImportProgress, DesktopTemplate } from "../desktop-template";

type DesktopMenuView = "list" | "add" | "manage" | "export" | "setup" | "archived" | "connections" | "connect";
type AddDesktopChoice = "blank" | "official" | "github" | "zip";

export function DesktopMenu({
  desktops,
  currentId,
  onSelect,
  onReload,
  background,
  onRelease,
  onLocate,
  onSetup,
  setupDesktopId,
  onImported,
  onSetupShown,
  importSource,
  onImportStarted,
  onPublishDesktop,
  running,
}: {
  desktops: DesktopRecord[];
  currentId?: string;
  onSelect: (id: string) => Promise<void>;
  onReload: () => Promise<DesktopRecord[]>;
  running: { id: string; noteId: string; name: string }[];
  background: { noteId: string; name: string; desktopName?: string }[];
  onRelease: (id: string) => void;
  onLocate: (id: string) => Promise<void>;
  onSetup: (id: string) => Promise<void>;
  onPublishDesktop?: (desktopId: string) => void;
  importSource?: { id: string; url: string; review?: string; path?: string };
  onImportStarted?: () => void;
  setupDesktopId?: string;
  onImported?: (desktop: DesktopImportResult) => void;
  onSetupShown?: () => void;
}) {
  useHostLocale();
  const rpc = useWorkbenchRpc();
  const client = useWorkbenchClient();
  const connected = useConnectedShell();
  const createNameId = useId(), repoUrlId = useId(), renameId = useId();
  const [creationLocation, setCreationLocation] = useState<string>();
  const creationClient = useRef(client);
  const allDesktops = useMemo(
    () => connected
      ? [...connected.desktops.filter(d => d.connectionId !== client.transport.connectionId), ...desktops.map(d => ({ ...d, connectionId: client.transport.connectionId }))]
      : [],
    [connected, desktops, client.transport.connectionId],
  );
  const locations = connected?.connections.length
    ? connected.connections
    : [{ id: client.transport.connectionId, name: ui("本机"), kind: 'local' as const, status: 'online' as const }];
  const desktopSubtitles = useMemo(() => {
    const map = new Map<string, string>();
    for (const d of desktops) {
      const caption = desktopImportCaption(d);
      if (caption) map.set(JSON.stringify([client.transport.connectionId, d.id]), caption);
    }
    return map;
  }, [desktops, client.transport.connectionId]);

  const selectCreated = async (id: string) => {
    if (creationClient.current === client) { await onReload(); await onSelect(id); }
    else await connected?.select({ connectionId: creationClient.current.transport.connectionId, desktopId: id });
    await connected?.refresh();
  };

  const resourceHost = useContext(ResourceClientContext);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [panel, setPanel] = useState<DesktopMenuView>("list");
  // Setup opened manually remembers its parent view; post-import setup stays until explicitly closed.
  const [setupOrigin, setSetupOrigin] = useState<"list" | "manage" | null>(null);
  const canGoBack = panel !== "list" && (panel !== "setup" || setupOrigin !== null);

  useEffect(() => {
    if (setupDesktopId && setupDesktopId === currentId) {
      setPanel('setup');
      setSetupOrigin(null);
      setOpen(true);
      onSetupShown?.();
    }
  }, [setupDesktopId, currentId, onSetupShown]);

  const [exportIncludeData, setExportIncludeData] = useState(false);
  const [exportFile, setExportFile] = useState<{ name: string; base64: string; downloadId?: string; preview: { manifest: string; files: string[]; externalCapabilities?: { capability: string; notes: string[] }[]; handoff?: string } } | null>(null);
  const exportManifest = exportFile?.preview.manifest;
  const exportTemplate = useMemo(() => {
    if (!exportManifest) return null;
    try { return JSON.parse(exportManifest) as Pick<DesktopTemplate, 'name' | 'notes'>; } catch { return { name: '', notes: [] }; }
  }, [exportManifest]);
  const [importing, setImporting] = useState(false);
  const [importNotice, setImportNotice] = useState<{ desktopId: string; warnings: NonNullable<DesktopImportResult['warnings']>; skipped: NonNullable<DesktopImportResult['skipped']> } | null>(null);
  useEffect(() => { setImportNotice(previous => previous && previous.desktopId !== currentId ? null : previous); }, [currentId]);

  const [elapsed, setElapsed] = useState(0);
  const requestId = useRef<string | null>(null);
  const archiveInput = useRef<HTMLInputElement>(null);
  const archiveAbort = useRef<AbortController | null>(null);
  const [archiveImport, setArchiveImport] = useState(false);
  useEffect(() => () => archiveAbort.current?.abort(), []);

  const [choice, setChoice] = useState<AddDesktopChoice>("blank");
  const [confirmArchive, setConfirmArchive] = useState(false);
  const [createName, setCreateName] = useState(() => nextDesktopName(desktops));
  const [createNameDirty, setCreateNameDirty] = useState(false);
  const [renameDraft, setRenameDraft] = useState("");
  const [url, setUrl] = useState("");

  useEffect(() => {
    const show = () => {
      if (busy || importing) return;
      setError('');
      setChoice('zip');
      setPanel('add');
      setOpen(true);
    };
    window.addEventListener('worka:import-desktop-zip', show);
    return () => window.removeEventListener('worka:import-desktop-zip', show);
  }, [busy, importing]);

  const [progress, setProgress] = useState<DesktopImportProgress | null>(null);
  const importPanel = useRef<HTMLElement>(null);
  useEffect(() => { if (progress?.selection) importPanel.current?.focus(); }, [progress?.selection?.id]);
  const [cancelling, setCancelling] = useState(false);
  const [resolving, setResolving] = useState(false);
  const [progressError, setProgressError] = useState('');

  useEffect(() => {
    if (!importing) return;
    const id = requestId.current;
    if (!id) return;
    const resources = new ResourceClient(creationClient.current);
    resources.start();
    const resource = resources.get<DesktopImportProgress | null>('desktop.importProgress', { requestId: id });
    const stop = resource.subscribe(() => {
      const state = resource.get();
      if (state.error) setProgressError(ui("暂时无法获取进度"));
      else if (state.value !== undefined) { setProgress(state.value); setProgressError(''); }
    });
    return () => { stop(); resources.clear(); };
  }, [importing]);

  const resolveImport = async (decision: 'retry' | 'skip') => {
    const id = requestId.current, failure = progress?.failure;
    if (!id || !failure) return;
    setResolving(true);
    try {
      await creationClient.current.rpc('desktop.resolveImport', { requestId: id, failureId: failure.id, decision });
      setProgress(current => current?.failure?.id === failure.id ? { ...current, failure: undefined } : current);
    } catch (cause) { setProgressError(errorMessage(cause, ui("没能处理这次导入失败"))); }
    finally { setResolving(false); }
  };

  const cancelImport = async () => {
    const id = requestId.current;
    if (!id) return;
    setCancelling(true);
    archiveAbort.current?.abort();
    try { await creationClient.current.rpc('desktop.cancelImport', { requestId: id }); }
    catch (e) { setProgressError(errorMessage(e, ui("没能取消导入"))); }
    finally { setCancelling(false); }
  };

  const selectImport = async (noteKeys: string[]) => {
    const id = requestId.current, selection = progress?.selection;
    if (!id || !selection) return;
    setResolving(true); setProgressError('');
    try {
      await creationClient.current.rpc('desktop.selectImport', { requestId: id, selectionId: selection.id, noteKeys });
      setProgress(current => current?.selection?.id === selection.id ? { ...current, selection: undefined, stage: ui("正在准备你的桌面"), total: noteKeys.length } : current);
    } catch (cause) { setProgressError(errorMessage(cause, ui("没能确认导入选择"))); }
    finally { setResolving(false); }
  };

  const stepBackPanel = () => {
    setError("");
    if (panel === "connect") { connected?.cancelConnect(); setPanel("connections"); return; }
    if (panel === "export") { setExportFile(null); setPanel("manage"); return; }
    if (panel === "setup" && setupOrigin === "manage") { setPanel("manage"); return; }
    if (panel === "manage" && confirmArchive) { setConfirmArchive(false); return; }
    connected?.cancelConnect();
    setPanel("list");
  };

  const popoverRef = useRef<HTMLDivElement>(null);
  useEscapeBack(open || importing, importing ? escapeLayer.install : escapeLayer.desktopMenu, () => {
    if (importing || (panel === "setup" && setupOrigin === null)) return false;
    if (busy && panel !== 'connect' && panel !== 'list') return false;
    if (panel !== "list") stepBackPanel();
    else { connected?.cancelConnect(); setOpen(false); }
  }, popoverRef, () => {
    if (importing || (panel === "setup" && setupOrigin === null) || (busy && panel !== 'connect' && panel !== 'list')) return false;
    connected?.cancelConnect();
    setConfirmArchive(false);
    setOpen(false);
  });

  const container = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!open) return;
    if (!(panel === 'add' && choice === 'blank' && !window.matchMedia?.('(pointer: coarse)').matches)) {
      popoverRef.current?.focus({ preventScroll: true });
    }
  }, [open]);

  useEffect(() => {
    if (!open || (panel === "setup" && setupOrigin === null)) return;
    const outside = (event: PointerEvent) => {
      if (document.querySelector('dialog:modal')) return;
      if (event.target instanceof Element && event.target.closest('[data-slot="select-content"]')) return;
      if (!container.current?.contains(event.target as Node)) {
        connected?.cancelConnect();
        setOpen(false);
      }
    };
    document.addEventListener("pointerdown", outside);
    return () => { document.removeEventListener("pointerdown", outside); };
  }, [open, panel, setupOrigin, connected]);

  useEffect(() => {
    if (!importing) return;
    setElapsed(0);
    const timer = window.setInterval(() => setElapsed(n => n + 1), 1000);
    return () => clearInterval(timer);
  }, [importing]);

  /** With a lead, a failure says what did not happen before why. */
  const run = async (operation: () => Promise<void>, lead?: string) => {
    setBusy(true);
    setError("");
    try {
      await operation();
    } catch (e) {
      setError(lead ? failureMessage(lead, e) : errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const openAdd = (initialChoice: AddDesktopChoice = "blank") => {
    setError("");
    setChoice(initialChoice);
    if (!createNameDirty || !createName.trim() || desktops.some(d => d.name.trim() === createName.trim())) {
      setCreateName(nextDesktopName(desktops));
      setCreateNameDirty(false);
    }
    setCreationLocation(undefined);
    setPanel("add");
  };

  const create = async () => {
    const trimmed = createName.trim();
    if (!trimmed) return;
    if (connected?.ownerNavigation && creationLocation && creationLocation !== client.transport.connectionId) {
      await connected.createDesktop(creationLocation, trimmed);
      setCreateNameDirty(false);
      setOpen(false);
      return;
    }
    creationClient.current = creationLocation && creationLocation !== client.transport.connectionId && connected ? await connected.client(creationLocation) : client;
    const d = await creationClient.current.rpc("desktop.create", { name: trimmed });
    await selectCreated(d.id);
    setCreateNameDirty(false);
    setOpen(false);
  };

  const install = async (official = false, source = url, importId: string = crypto.randomUUID(), targetLocation = creationLocation, review?: string, path?: string, archive?: File) => {
    if (connected?.ownerNavigation && targetLocation && targetLocation !== client.transport.connectionId) throw new Error(ui("请先打开这个连接中的桌面，再从模板导入"));
    creationClient.current = targetLocation && targetLocation !== client.transport.connectionId && connected ? await connected.client(targetLocation) : client;
    requestId.current = importId;
    setProgress(null); setProgressError(''); setCancelling(false); setImportNotice(null);
    const uploadController = archive ? new AbortController() : null;
    archiveAbort.current = uploadController;
    setArchiveImport(!!archive);
    setImporting(true);
    try {
      let d: DesktopImportResult;
      if (archive) {
        let stagedAddress: string | undefined;
        try {
          stagedAddress = (await stageDesktopArchive(creationClient.current.transport, archive, importId, uploadController!.signal, { deviceId, locale: uiLocale() })).address;
        } catch (stageError) {
          if (!(stageError instanceof DesktopArchiveImportError && (stageError.status === 404 || stageError.status === 405))) throw stageError;
        }
        d = stagedAddress
          ? await creationClient.current.rpc("desktop.import", {
              url: stagedAddress,
              official: false,
              interactive: true,
              chooseNotes: true,
              requestId: requestId.current,
            }, { signal: uploadController!.signal })
          : await importDesktopArchive(creationClient.current.transport, archive, importId, uploadController!.signal, { deviceId, locale: uiLocale() });
      } else {
        d = await creationClient.current.rpc("desktop.import", {
          url: source, ...(review ? { review } : {}), ...(path ? { path } : {}),
          official,
          interactive: true,
          chooseNotes: true,
          requestId: requestId.current,
        });
      }
      await selectCreated(d.id);
      if (creationClient.current === client) onImported?.(d);
      // The host already started every note; setup opens only for what the import could not do.
      if (d.warnings?.length || d.skipped?.length) {
        setImportNotice({ desktopId: d.id, warnings: d.warnings ?? [], skipped: d.skipped ?? [] });
        setPanel("setup"); setSetupOrigin(null); setOpen(true);
      } else setOpen(false);
    } catch (cause) {
      if (uploadController?.signal.aborted) {
        // Cancellation can race a committed import; refresh rather than inventing a rollback.
        setOpen(true);
        if (creationClient.current === client) await onReload();
        await connected?.refresh();
        return;
      }
      // The floating import card is outside the menu. Its pointer events may
      // have closed the menu, but a terminal failure must still be visible.
      setOpen(true);
      if (cause instanceof DesktopArchiveImportError) throw WorkbenchApiError.fromServer(cause.message, { status: cause.status, code: cause.code, details: cause.details });
      throw cause;
    } finally { archiveAbort.current = null; setImporting(false); requestId.current = null; }
  };

  const startedMarketImport = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!importSource || startedMarketImport.current === importSource.id) return;
    startedMarketImport.current = importSource.id;
    setOpen(true); setCreationLocation(client.transport.connectionId);
    onImportStarted?.();
    void run(() => install(false, importSource.url, importSource.id, client.transport.connectionId, importSource.review, importSource.path), ui("导入没有完成"));
  }, [importSource]);

  const active = desktops.find((d) => d.id === currentId);
  const openDesktops = useMemo(() => desktops.filter(d => !d.archived), [desktops]);
  const archivedDesktops = useMemo(() => desktops.filter(d => d.archived), [desktops]);
  const activeDesktopCount = connected ? allDesktops.filter(d => !d.archived).length : openDesktops.length;

  const readiness = useResourceValue<NoteReadiness[]>(resourceHost, 'desktop.readiness', open && active ? { desktopId: active.id } : null);
  const needsSetup = readiness.value?.filter(needsNoteSetup).length ?? 0;

  const activityRows = useMemo(() => {
    const byNote = new Map<string, { key: string; noteId: string; name: string; running: boolean; held: boolean; desktopName?: string }>();
    for (const r of running) {
      byNote.set(r.noteId, { key: `run:${r.noteId}`, noteId: r.noteId, name: r.name, running: true, held: false });
    }
    for (const b of background) {
      const existing = byNote.get(b.noteId);
      if (existing) {
        existing.held = true;
        if (!existing.desktopName && b.desktopName) existing.desktopName = b.desktopName;
      } else {
        byNote.set(b.noteId, { key: `hold:${b.noteId}`, noteId: b.noteId, name: b.name, running: false, held: true, desktopName: b.desktopName });
      }
    }
    return [...byNote.values()];
  }, [running, background]);

  const hasConnectionIssue = Boolean(connected && (connected.error || locations.some(loc => loc.status !== 'online' || Boolean(loc.error))));
  const showConnectionsAction = Boolean(
    connected && (
      locations.length > 1
      || hasConnectionIssue
      || connected.visibleDesktops !== undefined
      || (connected.canConnect && window.workaOwner?.remoteConnectionsEnabled !== false)
    ),
  );

  const importCard = <DesktopImportCard ref={importPanel} archive={archiveImport} official={choice === "official"} progress={progress} elapsed={elapsed} error={progressError}
    busy={resolving || cancelling} cancelling={cancelling} onCancel={() => void cancelImport()} onSelect={keys => void selectImport(keys)} onResolve={decision => void resolveImport(decision)} />;

  // The trigger stays in the toolbar while the import card floats below it, so the toolbar keeps its shape.
  if (importing) return <section className="desktop-switcher desktop-switcher-v2">
    <button type="button" className="desktop-trigger is-importing" disabled aria-label={ui("正在导入桌面")}><LoaderCircle size={17} className="desktop-trigger-spinner" /><span>{ui("正在导入桌面")}</span></button>
    {createPortal(importCard, document.body)}
  </section>;

  const loadExportPreview = async (includeData: boolean) => {
    if (!active) return;
    const file = await rpc("desktop.export", {
      desktopId: active.id,
      includeHandoff: true,
      includeData,
      omitBase64: true,
    });
    setExportFile(file);
  };

  const exportDesktop = async () => {
    if (!active) return;
    setExportIncludeData(false);
    await loadExportPreview(false);
    setPanel("export");
  };

  const downloadExport = async () => {
    let file = exportFile; if (!file) return;
    let blob: Blob;
    if (file.downloadId) {
      try {
        blob = await downloadDesktopArchive(client.transport, file.downloadId, undefined, { deviceId, locale: uiLocale() });
      } catch (cause) {
        if (cause instanceof DesktopArchiveImportError && cause.code === 'export-archive-expired' && active) {
          file = await rpc("desktop.export", { desktopId: active.id, includeHandoff: true, includeData: exportIncludeData, omitBase64: true });
          setExportFile(file);
          try {
            blob = file.downloadId
              ? await downloadDesktopArchive(client.transport, file.downloadId, undefined, { deviceId, locale: uiLocale() })
              : new Blob([Uint8Array.from(atob(file.base64), c => c.charCodeAt(0))], { type: "application/zip" });
          } catch (retryCause) {
            if (retryCause instanceof DesktopArchiveImportError) {
              throw WorkbenchApiError.fromServer(retryCause.message, { status: retryCause.status, code: retryCause.code, details: retryCause.details });
            }
            throw retryCause;
          }
        } else if (cause instanceof DesktopArchiveImportError) {
          throw WorkbenchApiError.fromServer(cause.message, { status: cause.status, code: cause.code, details: cause.details });
        } else {
          throw cause;
        }
      }
    } else {
      blob = new Blob([Uint8Array.from(atob(file.base64), c => c.charCodeAt(0))], { type: "application/zip" });
    }
    const href = URL.createObjectURL(blob);
    const a = document.createElement("a"); a.href = href; a.download = file.name; a.click(); setTimeout(() => URL.revokeObjectURL(href), 60_000);
  };

  const title = panel === "list" ? ui("全部桌面")
    : panel === "add" ? ui("添加桌面")
    : panel === "setup" ? ui("便笺设置")
    : panel === "export" ? ui("导出预览")
    : panel === "archived" ? ui("已归档桌面")
    : panel === "connect" ? ui("添加连接")
    : panel === "connections" ? ui("管理连接")
    : ui("管理桌面");

  const backLabel = panel === "connect" ? ui("返回管理连接")
    : panel === "export" || (panel === "setup" && setupOrigin === "manage") ? ui("返回管理桌面")
    : ui("返回桌面列表");

  const crossLocationImportBlocked = Boolean(connected?.ownerNavigation && creationLocation && creationLocation !== client.transport.connectionId && choice !== 'blank');

  return <section className="desktop-switcher desktop-switcher-v2" ref={container}>
    <button
      type="button"
      className="desktop-trigger"
      aria-label={ui("桌面：{p0}", { p0: active ? displayDesktopName(active.name) : ui("选择桌面") })}
      aria-expanded={open}
      onClick={() => {
        if (open && panel === "setup" && setupOrigin === null) return;
        if (open) connected?.cancelConnect();
        const nextOpen = !open;
        setOpen(nextOpen);
        if (nextOpen && connected && (connected.connections.length > 1 || hasConnectionIssue)) void connected.refresh();
        setPanel("list");
        setError("");
        setConfirmArchive(false);
        setExportFile(null);
      }}
    >
      <DesktopIcon size={19} />
      <span>{active ? displayDesktopName(active.name) : ui("选择桌面")}</span>
      <ChevronDown size={14} />
    </button>
    {open && <div className="desktop-dismiss" aria-hidden="true" onClick={() => {
      if (panel === "setup" && setupOrigin === null) return;
      connected?.cancelConnect();
      setOpen(false);
    }} />}
    {open && <div ref={popoverRef} tabIndex={-1} className="desktop-popover" data-view={panel} role="dialog" aria-label={title}>
      <header className="desktop-popover-header">
        {canGoBack && <button type="button" className="icon-button desktop-popover-back" aria-label={backLabel} onClick={stepBackPanel}><ArrowLeft size={16} /></button>}
        <strong>{title}</strong>
        {panel === "list" && <span className="panel-title-count">{activeDesktopCount}</span>}
        {panel === "archived" && <span className="panel-title-count">{archivedDesktops.length}</span>}
        <button type="button" className="icon-button desktop-popover-close" aria-label={ui("关闭桌面菜单")} onClick={() => { connected?.cancelConnect(); setConfirmArchive(false); setExportFile(null); setOpen(false); }}><X size={16} /></button>
      </header>
      <div className={`desktop-popover-body${panel === 'add' || panel === 'manage' || panel === 'export' ? ' is-form' : ''}`}>
        <Suspense fallback={<p className="desktop-popover-feedback" role="status">{ui("正在读取连接…")}</p>}>
          {panel === "list" && <>
            {connected ? <ConnectedDesktopPanel
              embedded
              connections={locations}
              desktops={allDesktops.filter(d => !d.archived)}
              desktopSubtitles={desktopSubtitles}
              selected={{ connectionId: client.transport.connectionId, desktopId: currentId ?? '' }}
              visibleDesktops={connected.visibleDesktops}
              savedDesktops={connected.savedDesktops}
              loading={connected.loading}
              error={connected.error}
              onSelect={async target => { await connected.select(target); setOpen(false); }}
              onManageConnections={() => { setPanel('connections'); void connected.refresh(); }}
              onRetry={connected.refresh}
            /> : <div className="desktop-list">
              {openDesktops.map(d => {
                const current = d.id === currentId;
                const subtitle = desktopImportCaption(d);
                return <button
                  type="button"
                  className={`desktop-row${current ? " is-current" : ""}`}
                  aria-current={current ? "page" : undefined}
                  disabled={busy}
                  key={d.id}
                  onClick={() => void run(async () => { await onSelect(d.id); setOpen(false); })}
                >
                  <DesktopMonogram desktop={d} />
                  <span className="desktop-row-copy"><strong>{displayDesktopName(d.name)}</strong>{subtitle && <small>{subtitle}</small>}</span>
                  {current && <Check size={16} aria-hidden="true" />}
                </button>;
              })}
            </div>}

            {activityRows.length > 0 && <section className="desktop-secondary ui-separated-top" aria-label={ui("后台活动")}>
              <h3>{ui.rich("后台活动")}<span>{activityRows.length}</span></h3>
              {activityRows.map(item => <div key={item.key} className="desktop-secondary-row">
                <button type="button" onClick={() => void run(async () => { await onLocate(item.noteId); setOpen(false); })}>
                  <span>{item.name}</span>
                  {item.running
                    ? <small className="is-running"><i aria-hidden="true" />{ui.rich("运行中")}</small>
                    : <small>{item.desktopName ? displayDesktopName(item.desktopName) : ui("后台运行")}</small>}
                </button>
                {item.held && !item.running && <button type="button" className="desktop-secondary-action" onClick={() => onRelease(item.noteId)}>{ui.rich("停止")}</button>}
              </div>)}
            </section>}

            <div className="desktop-menu-actions ui-separated-top">
              {active && needsSetup > 0 && <button type="button" className="desktop-action-row" onClick={() => { setSetupOrigin("list"); setPanel("setup"); }}>
                <Sparkles size={16} aria-hidden="true" />
                <span>{ui.rich("便笺设置")}</span>
                <StatusBadge tone="warning" aria-label={ui("{p0} 张便笺还差设置", { p0: needsSetup })}>{needsSetup}</StatusBadge>
                <ChevronRight size={15} aria-hidden="true" />
              </button>}
              <button type="button" className="desktop-action-row" disabled={busy} onClick={() => openAdd("blank")}>
                <Plus size={16} aria-hidden="true" />
                <span>{ui.rich("添加桌面")}</span>
                <ChevronRight size={15} aria-hidden="true" />
              </button>
              {active && <button type="button" className="desktop-action-row" onClick={() => { setRenameDraft(active.name); setConfirmArchive(false); setError(""); setPanel("manage"); }}>
                <Settings2 size={16} aria-hidden="true" />
                <span>{ui.rich("管理当前桌面")}</span>
                <ChevronRight size={15} aria-hidden="true" />
              </button>}
              {showConnectionsAction && connected && <button type="button" className="desktop-action-row" onClick={() => { setError(""); setPanel("connections"); void connected.refresh(); }}>
                <Monitor size={16} aria-hidden="true" />
                <span>{ui.rich("管理连接")}</span>
                {hasConnectionIssue && <StatusBadge dot tone="warning">{ui("需要处理")}</StatusBadge>}
                <ChevronRight size={15} aria-hidden="true" />
              </button>}
              {archivedDesktops.length > 0 && <button type="button" className="desktop-action-row" onClick={() => { setError(""); setPanel("archived"); }}>
                <Archive size={16} aria-hidden="true" />
                <span>{ui.rich("已归档")}</span>
                <span className="panel-title-count">{archivedDesktops.length}</span>
                <ChevronRight size={15} aria-hidden="true" />
              </button>}
            </div>
          </>}

          {panel === 'connections' && connected && <ConnectedDesktopManager
            embedded
            connections={locations}
            desktops={allDesktops.filter(d => !d.archived)}
            visibleDesktops={connected.visibleDesktops ?? allDesktops.filter(d => !d.archived).map(d => ({ connectionId: d.connectionId, desktopId: d.id }))}
            onSaveVisibleDesktops={async targets => { await connected.saveVisible(targets); setPanel('list'); }}
            onCreateDesktop={async id => { await connected.createDesktop(id); setOpen(false); }}
            onReconnect={connected.reconnect}
            onAuthorize={connected.authorize}
            onAddConnection={() => setPanel('connect')}
            onBack={() => { connected.cancelConnect(); setPanel('list'); }}
            onCancel={() => { connected.cancelConnect(); setPanel('list'); }}
            loading={connected.loading}
            error={connected.error}
          />}

          {panel === 'connect' && connected && (connected.canConnect
            ? <ConnectionChoices
                onCreateCloud={async () => { if (await connected.connect('cloud')) setPanel('connections'); }}
                onConnectLocal={async () => { if (await connected.connect('local')) setPanel('connections'); }}
                onCancel={() => { connected.cancelConnect(); setPanel('connections'); }}
                activity={connected.connectionActivity}
                error={connected.error}
              />
            : <div className="desktop-form"><p role="status">{ui.rich("当前客户端尚未提供连接入口。已有桌面可以继续使用。")}</p></div>)}

          {panel === "setup" && active && <>
            {importNotice?.desktopId === active.id && <div className="desktop-import-notice" role="status">
              {importNotice.warnings.length > 0 && <strong>{ui.rich("桌面已导入，{p0} 项需要处理", { p0: importNotice.warnings.length })}</strong>}
              {importNotice.skipped.map((item, index) => <p key={`skip:${index}`}>{ui("已跳过 {p0}：{p1}", { p0: item.name, p1: item.reason })}</p>)}
              {importNotice.warnings.map(warning => <p key={warning.connectionId ?? warning.noteId ?? warning.name}>{ui.rich("导入时，{p0}", { p0: warning.message })}</p>)}
            </div>}
            <DesktopSetup desktopId={active.id} onSetup={async noteId => { await onSetup(noteId); setOpen(false); }} />
          </>}

          {panel === "archived" && <div className="desktop-list">
            {archivedDesktops.map(d => {
              const subtitle = desktopArchiveCaption(d);
              return <div key={d.id} className="desktop-archived-row">
                <DesktopMonogram desktop={d} />
                <span className="desktop-row-copy"><strong>{displayDesktopName(d.name)}</strong>{subtitle && <small>{subtitle}</small>}</span>
                <Button type="button" size="sm" variant="secondary" disabled={busy} onClick={() => void run(async () => {
                  await rpc("desktop.restore", { desktopId: d.id });
                  await onReload();
                  await onSelect(d.id);
                  setOpen(false);
                })}>{ui.rich("恢复（桌面）")}</Button>
              </div>;
            })}
          </div>}

          {panel === "add" && <form className="desktop-form" onSubmit={e => {
            e.preventDefault();
            if (choice === "zip") { archiveInput.current?.click(); return; }
            void run(choice === "blank" ? create : () => install(choice === "official"), choice === "blank" ? ui("没能建好桌面") : ui("导入没有完成"));
          }}>
            {(locations.length > 1 || locations[0]?.status !== 'online') && <Suspense fallback={null}><NewDesktopLocationSelector
              connections={locations}
              currentConnectionId={client.transport.connectionId}
              value={creationLocation}
              onChange={setCreationLocation}
              isDisabled={busy}
              onManageConnections={() => setPanel('connections')}
            /></Suspense>}
            <div className="desktop-source-tabs" role="group" aria-label={ui("添加桌面")}>
              {([
                ['blank', Plus, ui("空白")],
                ['official', Sparkles, ui("开发者")],
                ['github', GitBranch, 'GitHub'],
                ['zip', FolderArchive, 'ZIP'],
              ] as const).map(([id, Icon, label]) => (
                <button type="button" aria-pressed={choice === id} key={id} onClick={() => { setError(""); setChoice(id); }}>
                  <Icon size={15} aria-hidden="true" />
                  <span>{label}</span>
                </button>
              ))}
            </div>
            {crossLocationImportBlocked && <p className="desktop-form-hint">{ui.rich("模板导入需要先打开这个位置的桌面。")}</p>}
            {choice === "blank" && <div className="desktop-field">
              <Label htmlFor={createNameId}>{ui.rich("桌面名称")}</Label>
              <Input
                id={createNameId}
                autoFocus={!window.matchMedia?.('(pointer: coarse)').matches}
                value={createName}
                onChange={e => { setCreateName(e.target.value); setCreateNameDirty(true); }}
              />
            </div>}
            {choice === "official" && <div className="desktop-template-preview">
              <p>{ui.rich("适合软件开发：执行台、候选预览、功能进展和知识库，全部从空白开始。")}</p>
            </div>}
            {choice === "github" && <div className="desktop-field">
              <Label htmlFor={repoUrlId}>{ui.rich("仓库地址")}</Label>
              <Input id={repoUrlId} type="url" required placeholder="https://github.com/owner/repo" value={url} onChange={e => setUrl(e.target.value)} />
              <small>{ui.rich("支持 GitHub / GitHub Enterprise HTTPS 仓库地址。导入后自动初始化；需要你操作时再询问。")}</small>
            </div>}
            {choice === "zip" && <div className="desktop-template-preview">
              <p>{ui("导入为新桌面。ZIP 可能包含可执行代码，请只选择可信来源。")}</p>
            </div>}
            <Button
              type={choice === "zip" ? "button" : "submit"}
              variant="default"
              className="desktop-primary"
              disabled={busy || crossLocationImportBlocked || (choice === "blank" && !createName.trim()) || (choice === "github" && !url.trim())}
              onClick={choice === "zip" ? () => archiveInput.current?.click() : undefined}
            >
              {choice === "zip" ? <><FolderArchive size={16} aria-hidden="true" />{ui("选择 ZIP 文件")}</>
                : choice === "github" ? <>{ui("导入桌面")}<ArrowRight size={16} aria-hidden="true" /></>
                : <>{ui("创建桌面")}<ArrowRight size={16} aria-hidden="true" /></>}
            </Button>
            <Input ref={archiveInput} type="file" accept=".zip,application/zip,application/x-zip-compressed" className="hidden" hidden aria-label={ui("从 ZIP 导入")} onChange={event => {
              const file = event.currentTarget.files?.[0]; event.currentTarget.value = '';
              if (file) void run(() => install(false, '', crypto.randomUUID(), creationLocation, undefined, undefined, file), ui("导入没有完成"));
            }} />
          </form>}

          {panel === "manage" && active && <div className="desktop-form desktop-manage-form">
            <form className="desktop-field" onSubmit={e => {
              e.preventDefault();
              const trimmed = renameDraft.trim();
              if (!trimmed || trimmed === active.name) return;
              void run(async () => { await rpc("desktop.update", { desktopId: active.id, name: trimmed }); await onReload(); setPanel("list"); });
            }}>
              <Label htmlFor={renameId}>{ui.rich("桌面名称")}</Label>
              <div className="desktop-rename-row">
                <Input id={renameId} value={renameDraft} onChange={e => setRenameDraft(e.target.value)} />
                {renameDraft.trim() && renameDraft.trim() !== active.name && <Button type="submit" size="sm" variant="default" disabled={busy}>{ui.rich("保存")}</Button>}
              </div>
            </form>
            <DesktopSourceLocation desktopId={active.id} />
            <div className="desktop-manage-actions ui-separated-top">
              <button type="button" className="desktop-action-row" disabled={busy} onClick={() => { setSetupOrigin("manage"); setPanel("setup"); }}>
                <Sparkles size={16} aria-hidden="true" />
                <span>{ui.rich("便笺设置")}</span>
                {needsSetup > 0 && <StatusBadge tone="warning" aria-label={ui("{p0} 张便笺还差设置", { p0: needsSetup })}>{needsSetup}</StatusBadge>}
                <ChevronRight size={15} aria-hidden="true" />
              </button>
              {onPublishDesktop && <button type="button" className="desktop-action-row" disabled={busy} onClick={() => { setOpen(false); onPublishDesktop(active.id); }}>
                <Upload size={16} aria-hidden="true" />
                <span>{ui.rich("发布或贡献桌面")}</span>
                <ChevronRight size={15} aria-hidden="true" />
              </button>}
              <button type="button" className="desktop-action-row" disabled={busy} onClick={() => void run(exportDesktop)}>
                <Download size={16} aria-hidden="true" />
                <span>{ui.rich("导出桌面模板")}</span>
                <ChevronRight size={15} aria-hidden="true" />
              </button>
              {confirmArchive ? <div className="desktop-archive-confirm" role="alertdialog" aria-labelledby="desktop-archive-title" aria-describedby="desktop-archive-copy">
                <strong id="desktop-archive-title">{ui.rich("归档“{p0}”？", { p0: displayDesktopName(active.name) })}</strong>
                <p id="desktop-archive-copy">{ui.rich("它的计划会暂停，正在进行的任务会先做完。之后可以在桌面列表里恢复。")}</p>
                <div>
                  <Button type="button" size="sm" variant="secondary" disabled={busy} onClick={() => setConfirmArchive(false)}>{ui.rich("取消")}</Button>
                  <Button type="button" size="sm" variant="destructive" disabled={busy} onClick={() => void run(async () => {
                    await rpc("desktop.archive", { desktopId: active.id });
                    const list = await onReload();
                    setConfirmArchive(false);
                    await onSelect(list.find(d => !d.archived)?.id ?? "");
                    setOpen(false);
                  })}>{ui.rich("归档")}</Button>
                </div>
              </div> : <button type="button" className="desktop-action-row is-archive" disabled={busy} onClick={() => setConfirmArchive(true)}>
                <FolderArchive size={16} aria-hidden="true" />
                <span>{ui.rich("归档桌面")}</span>
              </button>}
            </div>
          </div>}

          {panel === "export" && exportFile && exportTemplate && <div className="desktop-form desktop-export-preview">
            <div className="desktop-field">
              <strong>{ui("“{p0}”桌面模板", { p0: displayDesktopName(exportTemplate.name) })}</strong>
              <p className="desktop-export-copy">{ui("将 ZIP 导入 Worka，可用其中的 {p0} 张便笺及其布局和连接创建新桌面。", { p0: exportTemplate.notes?.length ?? 0 })}</p>
            </div>
            <Label className="desktop-export-option">
              <Checkbox
                checked={exportIncludeData}
                disabled={busy}
                onCheckedChange={checked => {
                  const next = checked === true;
                  setExportIncludeData(next);
                  void run(() => loadExportPreview(next));
                }}
              />
              <span>{ui("附带便笺数据")}</span>
            </Label>
            <Button type="button" variant="default" className="desktop-primary" disabled={busy} onClick={() => void run(downloadExport)}><Download size={16} aria-hidden="true" />{ui.rich("下载")}</Button>
          </div>}
        </Suspense>
      </div>
      {(busy || error) && <footer className="desktop-popover-footer">
        {busy && <p className="desktop-popover-feedback" role="status"><LoaderCircle size={14} className="animate-spin" />{ui.rich("正在处理…")}</p>}
        {error && <p className="desktop-popover-feedback" role="alert">{error}</p>}
      </footer>}
    </div>}
  </section>;
}

function desktopImportCaption(desktop: DesktopRecord) {
  if (desktop.source?.repository) return ui("导入自 {p0}", { p0: desktop.source.repository.replace(/^https?:\/\/[^/]+\//, "") });
  return undefined;
}

function desktopArchiveCaption(desktop: DesktopRecord) {
  if (desktop.source?.repository) return ui("导入自 {p0}", { p0: desktop.source.repository.replace(/^https?:\/\/[^/]+\//, "") });
  if (desktop.createdAt) return ui("{p0}创建", { p0: new Date(desktop.createdAt).toLocaleDateString(uiLocale(), { month: "long", day: "numeric" }) });
  return undefined;
}

/** "新桌面", then "新桌面 2", "新桌面 3"… so new desktops never share a name. */
export function nextDesktopName(desktops: DesktopRecord[], base = ui("新桌面")) {
  const taken = new Set(desktops.map(d => d.name.trim()));
  if (!taken.has(base)) return base;
  let index = 2;
  while (taken.has(`${base} ${index}`)) index += 1;
  return `${base} ${index}`;
}

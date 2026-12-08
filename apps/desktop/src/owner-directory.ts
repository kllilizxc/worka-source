import { readFile, writeFile, rename } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { WORKA_CLOUD_PORTAL, desktopEntryUrl, pairingEntry, validDesktopTarget, type WorkaSourceKind } from '../../../src/worka-source-contract';
import { parseWorkbenchHref } from '@dsh-workbench/runtime';
import type { OwnerShellRequest, OwnerShellResponse } from '../../../src/web/owner-navigation-adapter';
import type { OwnerDesktopCatalog } from '../../../src/owner-desktop-contract';

export interface DesktopSource { id: string; name: string; kind: WorkaSourceKind; origin: string; entryUrl: string; instanceId?: string }
interface StoredTarget { connectionId: string; desktopId?: string; href?: string }
interface Registry { version: 1; firstConnectionPending?: boolean; firstLocalModelSetupPending?: boolean; phoneDiscovery?: 'displayed' | 'dismissed'; sources: DesktopSource[]; current?: StoredTarget; pages?: StoredTarget[]; visibility?: { connectionId: string; desktopId: string }[] }
const id = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9._-]{1,128}$/.test(value);
const appHref = (value: unknown) => typeof value === 'string' && value.startsWith('/') && !value.startsWith('//') ? parseWorkbenchHref(value)?.href : undefined;
const CANONICAL_UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
export function officialCloudWorkspace(value: string) {
  try { const url = new URL(value); return url.protocol === 'https:' && !url.username && !url.password && !url.port && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.workspaces\.wor-ka\.top$/.test(url.hostname); } catch { return false; }
}
export function officialCloudEdge(value: string) {
  try { const url = new URL(value); return url.protocol === 'https:' && !url.username && !url.password && !url.port && url.origin === value && /^[a-z0-9-]{1,63}\.relay\.wor-ka\.top$/.test(url.hostname); } catch { return false; }
}
export function parseCloudDirectory(value: unknown): DesktopSource[] {
  const data = value as { version?: number; sources?: unknown[] };
  if (data?.version !== 1 || !Array.isArray(data.sources) || data.sources.length > 32) throw new Error('云桌面目录无效，请重新登录');
  const seen = new Set<string>(), seenOrigins = new Set<string>();
  return data.sources.map(value => {
    const row = value as DesktopSource;
    const entry = new URL(row.entryUrl);
    const edge = officialCloudEdge(row.origin);
    const uuid = edge ? (entry.searchParams.get('workspace') ?? '') : new URL(row.origin).hostname.split('.')[0]!;
    if (!id(row.id) || row.id !== `cloud-${uuid}` || !CANONICAL_UUID.test(uuid) || seen.has(row.id) || seenOrigins.has(row.origin) || row.kind !== 'cloud' || typeof row.name !== 'string' || !row.name.trim() || row.name.length > 128 || !(edge || officialCloudWorkspace(row.origin)) || new URL(row.origin).origin !== row.origin || entry.origin !== WORKA_CLOUD_PORTAL || entry.pathname !== '/enter' || entry.searchParams.get('workspace') !== uuid || entry.searchParams.getAll('workspace').length !== 1 || [...entry.searchParams.keys()].some(key => key !== 'workspace') || entry.hash || entry.username || entry.password) throw new Error('云桌面目录身份不匹配');
    seen.add(row.id); seenOrigins.add(row.origin);
    return { id: row.id, name: row.name, kind: row.kind, origin: row.origin, entryUrl: entry.href };
  });
}
/** This allowlist comes only from the authenticated portal's merchant configuration. */
export function checkoutOrigins(value: unknown): string[] {
  const data = value as { version?: number; checkoutOrigins?: unknown };
  if (data?.version !== 1 || !Array.isArray(data.checkoutOrigins) || data.checkoutOrigins.length > 16) throw new Error('付款入口尚未确认');
  return data.checkoutOrigins.map(value => {
    const url = new URL(String(value));
    if (url.origin !== value || url.protocol !== 'https:' || url.username || url.password) throw new Error('付款入口无效');
    return url.origin;
  });
}
export interface DirectoryPorts {
  localOrigin(): string;
  fetch(url: string, options: RequestInit): Promise<Response>;
  navigate(url: string, signal?: AbortSignal): Promise<void>;
  /** Isolated login/pair browser, with no native capabilities. */
  authenticate(url: string, kind: 'cloud' | 'remote', signal: AbortSignal): Promise<string>;
}
export class DesktopOwnerDirectory {
  private state: Registry = { version: 1, sources: [] };
  private writes = Promise.resolve();
  private navigationRevision = 0;
  private verified = new Map<string, string>();
  private pendingNavigation?: { revision: number; target: { connectionId: string; desktopId: string; href?: string } };
  private resuming?: { connectionId: string; desktopId?: string };
  private pending = new Map<string, AbortController>();
  constructor(readonly path: string, readonly ports: DirectoryPorts, readonly options: { localOnly?: boolean } = {}) {}
  async restore() {
    try {
      const data = JSON.parse(await readFile(this.path, 'utf8')) as Registry;
      if (data.version !== 1 || !Array.isArray(data.sources)) return;
      const sources: DesktopSource[] = [];
      for (const row of data.sources) {
        try {
          if (!row || !id(row.id) || typeof row.name !== 'string' || !row.name.trim() || row.name.length > 128 || typeof row.instanceId !== 'string' || !row.instanceId || row.instanceId.length > 512 || !this.safeOrigin(row.origin) || sources.some(value => value.id === row.id || value.origin === row.origin)) continue;
          const entry = new URL(row.entryUrl);
          if (row.kind === 'cloud') parseCloudDirectory({ version: 1, sources: [row] });
          else if (row.kind !== 'remote' || entry.origin !== row.origin || entry.pathname !== '/pair' || entry.search || entry.hash || entry.username || entry.password) continue;
          sources.push({ id: row.id, name: row.name, kind: row.kind, origin: row.origin, entryUrl: entry.href, instanceId: row.instanceId });
        } catch { /* A damaged entry does not change another source's trust. */ }
      }
      this.state = { version: 1, sources, ...(data.firstConnectionPending === true ? { firstConnectionPending: true } : {}), ...(data.firstLocalModelSetupPending === true ? { firstLocalModelSetupPending: true } : {}), ...(data.phoneDiscovery === 'displayed' || data.phoneDiscovery === 'dismissed' ? { phoneDiscovery: data.phoneDiscovery } : {}),
        ...(data.current && id(data.current.connectionId) && (!data.current.desktopId || validDesktopTarget(data.current.desktopId)) ? { current: { connectionId: data.current.connectionId, ...(data.current.desktopId ? {desktopId:data.current.desktopId} : {}), ...(typeof data.current.href === 'string' && parseWorkbenchHref(data.current.href)?.href === data.current.href ? {href:data.current.href} : {}) } } : {}),
        ...(Array.isArray(data.pages) ? {pages: data.pages.filter(row => row && id(row.connectionId) && validDesktopTarget(row.desktopId) && typeof row.href === 'string' && parseWorkbenchHref(row.href)?.href === row.href).slice(-200)} : {}),
        ...(Array.isArray(data.visibility) && data.visibility.every(row => id(row.connectionId) && typeof row.desktopId === 'string') ? { visibility: data.visibility } : {}), };
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error; }
  }
  private safeOrigin(value: unknown): value is string { try { const url = new URL(String(value)); return url.origin === value && url.protocol === 'https:' && !url.username && !url.password; } catch { return false; } }
  private save() {
    const json = JSON.stringify(this.state);
    const next = this.writes.then(async () => { await writeFile(this.path + '.tmp', json, { mode: 0o600 }); await rename(this.path + '.tmp', this.path); });
    this.writes = next.catch(() => {}); return next;
  }
  local(): DesktopSource { const origin = this.ports.localOrigin(); return { id: 'local', name: '这台电脑', kind: 'local', origin, entryUrl: origin + '/workbench/' }; }
  sources() { return [this.local(), ...(this.options.localOnly ? [] : this.state.sources)]; }
  source(sourceId: string) { const found = this.sources().find(row => row.id === sourceId); if (!found) throw new Error('桌面来源不可用，请重新连接'); return found; }
  bootstrap(url: string): { connectionId?: string; desktopId?: string } | undefined {
    const value = new URL(url); if (value.pathname !== '/workbench/') return undefined;
    const source = this.sources().find(row => row.origin === value.origin && (row.kind === 'local' || this.verified.get(row.id) === row.instanceId)); if (!source) return undefined;
    if (source.id === 'local' && (!this.state.current || value.searchParams.get('choose') === '1')) return {};
    const target = this.pendingNavigation?.target.connectionId === source.id && value.searchParams.get('desktop') === this.pendingNavigation.target.desktopId ? this.pendingNavigation.target : this.state.current;
    return { connectionId: source.id, ...(target?.connectionId === source.id && target.desktopId ? { desktopId: target.desktopId } : {}) };
  }
  isAdmittedDocument(url: string) { try { return new URL(url).pathname === '/workbench/' && this.sources().some(row => row.origin === new URL(url).origin && (row.kind === 'local' || this.verified.get(row.id) === row.instanceId)); } catch { return false; } }
  permits(url: string) { try { return this.sources().some(row => row.origin === new URL(url).origin); } catch { return false; } }
  resumeUrl() { if (!this.state.current) return this.local().entryUrl; try { const row = this.source(this.state.current.connectionId); return desktopEntryUrl(row.origin + '/workbench/', this.state.current.desktopId, this.state.current.href); } catch { return this.local().entryUrl; } }
  private rememberPage(target: StoredTarget) {
    if (!target.desktopId || !target.href) return;
    this.state.pages = [...(this.state.pages ?? []).filter(row => row.connectionId !== target.connectionId || row.desktopId !== target.desktopId), {...target}].slice(-200);
  }
  /** Only the already admitted document can checkpoint its source-scoped page. */
  async rememberLocation(value: string) {
    const url = new URL(value);
    if (!this.isAdmittedDocument(value)) return;
    const source = this.sources().find(row => row.origin === url.origin);
    const target = this.pendingNavigation?.target ?? this.state.current;
    if (!source || !target || target.connectionId !== source.id) return;
    const parsed = parseWorkbenchHref(url.hash.slice(1) || '/');
    if (!parsed || parsed.href === target.href) return;
    const hintedDesktop = url.searchParams.get('desktop');
    if (hintedDesktop && hintedDesktop !== target.desktopId) return;
    target.href = parsed.href;
    if (this.pendingNavigation) return; // The completed owner handoff persists this target.
    this.rememberPage(target); await this.save();
  }
  /** A fresh App must show the connection choice even if host startup creates a local desktop. */
  async requireFirstConnection() {
    if (this.state.current || this.state.sources.length) return;
    this.state.firstConnectionPending = true;
    await this.save();
  }
  async migrateExistingLocal() {
    // Keep remote records on disk, but enter the local workspace in local-only builds.
    if (this.options.localOnly && this.state.current?.connectionId !== 'local') {
      await this.chooseLocal();
      return this.state.current;
    }
    if (this.state.firstConnectionPending || this.state.current || this.state.sources.length) return this.state.current;
    const catalog = await this.catalog('local');
    const first = catalog.desktops.find(row => !row.archived);
    if (first) { this.state.current = { connectionId: 'local', desktopId: first.id }; await this.save(); }
    return this.state.current;
  }
  async resumeTarget() {
    const target = this.state.current;
    if (target && target.connectionId !== 'local' && !this.options.localOnly) {
      const source = this.source(target.connectionId);
      try { await this.catalog(source.id); }
      catch (error) {
        if ((error as { status?: number }).status !== 401) throw error;
        if (source.kind === 'remote') { this.resuming = target; throw new Error('此电脑需要重新批准。请选择其他桌面，再粘贴这台电脑新生成的连接链接。'); }
        const entry = source.kind === 'cloud' ? desktopEntryUrl(source.entryUrl, target.desktopId, target.href) : source.entryUrl;
        await this.ports.authenticate(entry, source.kind === 'cloud' ? 'cloud' : 'remote', AbortSignal.timeout(10 * 60_000));
        await this.catalog(source.id);
      }
    }
    return this.resumeUrl();
  }
  firstLocalModelSetupPending() { return this.state.firstLocalModelSetupPending === true; }
  async finishFirstLocalModelSetup() { if (this.state.firstLocalModelSetupPending) { this.state.firstLocalModelSetupPending = false; await this.save(); } }
  phoneDiscovery() { return this.state.phoneDiscovery; }
  async rememberPhoneDiscovery(value: unknown) { if (value !== 'displayed' && value !== 'dismissed') throw new Error('手机提示状态无效'); this.state.phoneDiscovery = value; await this.save(); }
  async chooseLocal() {
    this.resuming = undefined;
    this.state.current = { connectionId: 'local' };
    if (this.state.firstConnectionPending) this.state.firstLocalModelSetupPending = true;
    this.state.firstConnectionPending = false;
    await this.save();
  }
  private async json(url: string, options: RequestInit = {}) {
    const response = await this.ports.fetch(url, { ...options, credentials: 'include', cache: 'no-store', redirect: 'error' });
    if (!response.ok) throw Object.assign(new Error(response.status === 401 ? '请重新登录或批准连接' : '暂时无法读取桌面，请重试'), { status: response.status });
    return response.json();
  }
  async catalog(sourceId: string, signal = AbortSignal.timeout(15_000)): Promise<OwnerDesktopCatalog> {
    const source = this.source(sourceId);
    let data: OwnerDesktopCatalog;
    try { data = await this.json(source.origin + '/workbench/desktops', { signal }) as OwnerDesktopCatalog; }
    catch (error) {
      if (source.kind !== 'local' || (error as { status?: number }).status !== 401) throw error;
      // The private host rotates its cookie after restart even when the visible
      // client restores a cloud desktop. Prime only its exact process-owned origin.
      const entry = await this.ports.fetch(source.entryUrl, { credentials: 'include', cache: 'no-store', redirect: 'error', signal });
      if (!entry.ok) throw error; await entry.body?.cancel();
      data = await this.json(source.origin + '/workbench/desktops', { signal }) as OwnerDesktopCatalog;
    }
    if (data?.desktopProtocolVersion !== 1 || typeof data.instanceId !== 'string' || !data.instanceId || data.instanceId.length > 512 || !Array.isArray(data.desktops) || !data.desktops.every(row => typeof row.id === 'string' && typeof row.name === 'string' && typeof row.archived === 'boolean') || source.instanceId && source.instanceId !== data.instanceId) { this.verified.delete(source.id); throw new Error('桌面来源身份已变化，请重新连接'); }
    if (source.kind !== 'local') this.verified.set(source.id, data.instanceId);
    return data;
  }
  private async admit(source: DesktopSource, signal: AbortSignal) {
    const data = await this.json(source.origin + '/workbench/desktops', { signal }) as OwnerDesktopCatalog;
    if (data?.desktopProtocolVersion !== 1 || typeof data.instanceId !== 'string' || !data.instanceId || data.instanceId.length > 512 || !Array.isArray(data.desktops) || !data.desktops.every(row => typeof row.id === 'string' && typeof row.name === 'string' && typeof row.archived === 'boolean')) throw new Error('桌面授权尚未完成');
    signal.throwIfAborted();
    const existing = this.state.sources.find(row => row.id === source.id);
    if (existing?.instanceId && existing.instanceId !== data.instanceId) throw new Error('桌面来源身份已变化，请重新连接');
    this.state.sources = [...this.state.sources.filter(row => row.id !== source.id && row.origin !== source.origin), { ...source, instanceId: data.instanceId }]; await this.save();
    this.verified.set(source.id, data.instanceId);
    return source.id;
  }
  private async connect(kind: string, signal: AbortSignal, link?: string) {
    if (this.options.localOnly) throw new Error('当前版本只支持本机桌面');
    if (kind === 'cloud') {
      const opened = new URL(await this.ports.authenticate(WORKA_CLOUD_PORTAL + '/enter', 'cloud', signal));
      const sources = parseCloudDirectory(await this.json(WORKA_CLOUD_PORTAL + '/api/desktop-sources', { signal }));
      const source = sources.find(row => row.origin === opened.origin); if (!source) throw new Error('当前账号尚未授权这个云桌面');
      const connectionId = await this.admit(source, signal);
      const desktopId = opened.searchParams.get('desktop');
      return { connectionId, ...(validDesktopTarget(desktopId) ? { desktopId } : {}) };
    }
    if (!['local', 'remote'].includes(kind)) throw new Error('请选择桌面来源');
    const invitation = pairingEntry(link ?? '');
    const origin = new URL(invitation).origin;
    const opened = new URL(await this.ports.authenticate(invitation, 'remote', signal));
    if (opened.origin !== origin) throw new Error('连接来源发生变化，请重新连接');
    const status = await this.ports.fetch(origin + '/remote/v1/owner/status', { credentials: 'include', redirect: 'error', signal });
    if (status.status !== 204 || status.headers.get('x-worka-owner-gateway') !== '1') throw new Error('电脑尚未批准连接');
    const catalog = await this.json(origin + '/workbench/desktops', { signal }) as OwnerDesktopCatalog;
    if (!catalog?.instanceId) throw new Error('电脑身份尚未确认');
    const sourceId = 'remote-' + createHash('sha256').update(catalog.instanceId).digest('hex').slice(0, 32);
    const connectionId = await this.admit({ id: sourceId, name: '我的电脑', kind: 'remote', origin, entryUrl: origin + '/pair' }, signal);
    const desktopId = this.resuming?.connectionId === connectionId ? this.resuming.desktopId : opened.searchParams.get('desktop');
    this.resuming = undefined;
    return { connectionId, ...(validDesktopTarget(desktopId) ? { desktopId } : {}) };
  }
  cancel(requestId: string) { this.pending.get(requestId)?.abort(); }
  async request(request: OwnerShellRequest): Promise<OwnerShellResponse> {
    const controller = new AbortController(); this.pending.set(request.requestId, controller);
    try {
      if (request.version !== 1 || !id(request.requestId) || !request.input || typeof request.input !== 'object') throw new Error('桌面请求无效');
      const input = request.input, signal = controller.signal; let data: unknown;
      switch (request.method) {
        case 'connections.list': data = await Promise.all(this.sources().map(async row => {
          try { await this.catalog(row.id, AbortSignal.any([signal, AbortSignal.timeout(15_000)])); return { id: row.id, name: row.name, kind: row.kind, status: 'online' }; }
          catch (error) { return { id: row.id, name: row.name, kind: row.kind, status: (error as { status?: number }).status === 401 ? 'auth-required' : 'offline', error: error instanceof Error ? error.message : '暂时无法读取桌面' }; }
        })); break;
        case 'connections.connect': data = await this.connect(String(input.kind), signal, typeof input.link === 'string' ? input.link : undefined); break;
        case 'desktops.list': data = await this.catalog(String(input.connectionId), signal); break;
        case 'desktops.create': {
          const row = this.source(String(input.connectionId));
          if (typeof input.name !== 'string' || !input.name.trim() || input.name.length > 120) throw new Error('请填写桌面名称');
          data = await this.json(row.origin + '/workbench/desktops', { method: 'POST', headers: { Origin: row.origin, 'content-type': 'application/json' }, body: JSON.stringify({ name: input.name }), signal }); break;
        }
        case 'desktops.open': {
          const revision = ++this.navigationRevision;
          const source = this.source(String(input.connectionId)); const catalog = await this.catalog(source.id, signal);
          const selected = input.desktopId ?? (this.state.current?.connectionId === source.id ? this.state.current.desktopId : undefined)
            ?? catalog.desktops.find(row => !row.archived)?.id;
          if (typeof selected !== 'string' || !catalog.desktops.some(row => row.id === selected && !row.archived)) throw new Error('所选桌面已不可用');
          const href = input.href === undefined ? this.state.pages?.find(row => row.connectionId === source.id && row.desktopId === selected)?.href : appHref(input.href);
          if (input.href !== undefined && !href) throw new Error('页面地址不属于这个 Worka 来源');
          if (input.notificationId !== undefined && (typeof input.notificationId !== 'string' || !input.notificationId || input.notificationId.length > 512 || /[\u0000-\u001f]/.test(input.notificationId))) throw new Error('通知地址无效');
          signal.throwIfAborted(); if (revision !== this.navigationRevision) throw new Error('已有更新的桌面选择');
          const target = { connectionId: source.id, desktopId: selected, ...(href ? {href} : {}) }, previous = this.state.current, previousFirstConnectionPending = this.state.firstConnectionPending, previousModelSetupPending = this.state.firstLocalModelSetupPending;
          this.pendingNavigation = { revision, target };
          try {
            const entry = new URL(desktopEntryUrl(source.origin + '/workbench/', target.desktopId, href));
            if (typeof input.notificationId === 'string') entry.searchParams.set('notification', input.notificationId);
            await this.ports.navigate(entry.href, signal);
            signal.throwIfAborted(); if (revision !== this.navigationRevision) throw new Error('已有更新的桌面选择');
            this.state.current = target;
            if (this.state.firstConnectionPending && source.id === 'local') this.state.firstLocalModelSetupPending = true;
            this.state.firstConnectionPending = false;
            this.rememberPage(target);
            try { await this.save(); signal.throwIfAborted(); }
            catch (error) { if (revision === this.navigationRevision && this.state.current === target) { this.state.current = previous; this.state.firstConnectionPending = previousFirstConnectionPending; this.state.firstLocalModelSetupPending = previousModelSetupPending; await this.save(); } throw error; }
            data = { opened: true, ...target };
          } finally { if (this.pendingNavigation?.revision === revision) this.pendingNavigation = undefined; }
          break;
        }
        case 'desktops.remember': {
          const source = this.source(String(input.connectionId));
          if (this.pendingNavigation?.target.connectionId === source.id && this.pendingNavigation.target.desktopId === input.desktopId) { data = null; break; }
          if (this.state.current?.connectionId !== source.id || typeof input.desktopId !== 'string') throw new Error('桌面目标与当前来源不匹配');
          const revision = ++this.navigationRevision;
          const catalog = await this.catalog(source.id, signal);
          if (!catalog.desktops.some(row => row.id === input.desktopId && !row.archived)) throw new Error('所选桌面已不可用');
          const href = input.href === undefined ? this.state.current?.desktopId === input.desktopId ? this.state.current.href : this.state.pages?.find(row => row.connectionId === source.id && row.desktopId === input.desktopId)?.href : appHref(input.href);
          if (input.href !== undefined && !href) throw new Error('页面地址不属于这个 Worka 来源');
          signal.throwIfAborted(); if (revision !== this.navigationRevision) throw new Error('已有更新的桌面选择'); this.state.current = { connectionId: source.id, desktopId: input.desktopId, ...(href ? {href} : {}) }; this.rememberPage(this.state.current); await this.save(); data = null; break;
        }
        case 'desktops.visibility.get': data = { targets: this.state.visibility ?? null }; break;
        case 'desktops.visibility.set': {
          if (!Array.isArray(input.targets) || !input.targets.every(row => row && id(row.connectionId) && typeof row.desktopId === 'string')) throw new Error('桌面显示设置无效');
          this.state.visibility = input.targets.map(row => ({ connectionId: row.connectionId, desktopId: row.desktopId })); await this.save(); data = null; break;
        }
        case 'connections.reconnect': await this.catalog(String(input.connectionId), signal); data = null; break;
        case 'connections.authorize': {
          const row = this.source(String(input.connectionId));
          if (row.kind === 'local') { await this.catalog(row.id, signal); data = null; break; }
          const entry = row.kind === 'remote' ? pairingEntry(typeof input.link === 'string' ? input.link : '') : row.entryUrl;
          if (row.kind === 'remote' && new URL(entry).origin !== row.origin) throw new Error('请使用这台电脑新生成的连接链接');
          const target = this.state.current?.connectionId === row.id ? this.state.current : undefined;
          await this.ports.authenticate(desktopEntryUrl(entry, target?.desktopId, row.kind === 'cloud' ? target?.href : undefined), row.kind, signal); await this.catalog(row.id, signal); data = null; break;
        }
        default: throw new Error('不支持的桌面操作');
      }
      return { version: 1, requestId: request.requestId, ok: true, data };
    } catch (error) { return { version: 1, requestId: request.requestId, ok: false, error: { code: (error as { status?: number }).status === 401 ? 'auth-required' : 'failed', message: error instanceof Error ? error.message : '操作未完成' } }; }
    finally { this.pending.delete(request.requestId); }
  }
}

import { requestComputerLink } from './browser-connections';
import { ui } from './ui-copy';
import type { DesktopRecord } from '../core/types';
import { OWNER_DESKTOP_PROTOCOL_VERSION, type OwnerDesktopCatalog, type OwnerDesktopCreated } from '../owner-desktop-contract';
import type { BackendConnection, BackendKind, ConnectedDesktopTarget, ConnectionGateway } from './connection-directory';

export type OwnerShellMethod = 'connections.list' | 'connections.connect' | 'connections.reconnect' | 'connections.authorize' | 'desktops.list' | 'desktops.create' | 'desktops.open' | 'desktops.visibility.get' | 'desktops.visibility.set' | 'desktops.remember';
export interface OwnerShellRequest { version: 1; requestId: string; method: OwnerShellMethod; input: Record<string, unknown> }
export interface OwnerShellResponse { version: 1; requestId: string; ok: boolean; data?: unknown; error?: { code: string; message: string } }
/** Injected only into a validated main-frame /workbench document by the native
 * shell. Origins and credentials stay native; iframe content gets no bridge. */
export interface OwnerShellBridge {
  readonly client?: 'desktop' | 'ios';
  readonly cloudEnabled?: boolean;
  /** App edition capability. Absent in web and older shells. */
  readonly remoteConnectionsEnabled?: boolean;
  request(request: OwnerShellRequest): Promise<OwnerShellResponse>;
  cancel(requestId: string): void;
  subscribe?(listener: () => void): () => void;
  onNotification?(callback: (event: { notificationId: string; href?: string; entryUrl: string; connectionId: string; desktopId?: string }) => void): () => void;
}
declare global { interface Window { workaOwner?: OwnerShellBridge } }
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const identity = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9._-]{1,128}$/.test(value);
const text = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 1024;

/** Concrete bridge adapter for owner-origin navigation. Background operations
 * are small native directory requests; Worka/DSH streams stay in the one visible
 * owner WebView and keep that owner's ordinary authenticated origin. */
export function ownerNavigationGateway(bridge: OwnerShellBridge, current?: { connectionId: string; desktopId?: string }): ConnectionGateway {
  if (current && !identity(current.connectionId)) throw new Error(ui("当前电脑连接标识无效"));
  const kinds = new Map<string, BackendKind>();
  const invoke = (method: OwnerShellMethod, input: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> => {
    signal?.throwIfAborted();
    const requestId = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (error?: Error, data?: unknown) => {
        if (settled) return; settled = true; signal?.removeEventListener('abort', abort);
        error ? reject(error) : resolve(data);
      };
      const abort = () => { try { bridge.cancel(requestId); } catch { /* The local wait still ends if the native view is closing. */ } finally { finish(Object.assign(new Error(ui("连接操作已取消")), { code: 'cancelled' })); } };
      signal?.addEventListener('abort', abort, { once: true });
      Promise.resolve().then(() => {
        if (settled || signal?.aborted) return undefined;
        return bridge.request({ version: 1, requestId, method, input });
      }).then(response => {
        if (settled) return;
        if (!object(response) || response.version !== 1 || response.requestId !== requestId || typeof response.ok !== 'boolean') { finish(new Error(ui("电脑连接回复无效，请重新连接"))); return; }
        if (!response.ok) {
          const error = new Error(text(response.error?.message) ? response.error.message : ui("电脑连接没有完成"));
          Object.assign(error, {
            ...(text(response.error?.code) ? { code: response.error.code } : {}),
            status: response.error?.code === 'auth-required' ? 401 : undefined,
          });
          finish(error); return;
        }
        finish(undefined, response.data);
      }, cause => finish(cause instanceof Error ? cause : new Error(ui("电脑连接没有完成"))));
    });
  };
  return {
    mode: 'owner-navigation', currentConnectionId: current?.connectionId, initialDesktopId: current?.desktopId, hasCurrentBackend: !!current,
    async readVisibility(signal) {
      const result = await invoke('desktops.visibility.get', {}, signal);
      if (!object(result) || result.targets !== null && (!Array.isArray(result.targets) || !result.targets.every(target => object(target) && identity(target.connectionId) && text(target.desktopId)))) throw new Error(ui("桌面显示设置无效"));
      return result.targets === null ? undefined : (result.targets as ConnectedDesktopTarget[]).map(({ connectionId, desktopId }) => ({ connectionId, desktopId }));
    },
    async saveVisibility(targets, signal) { await invoke('desktops.visibility.set', { targets }, signal); },
    async list(signal) {
      const rows = await invoke('connections.list', {}, signal);
      if (!Array.isArray(rows) || !rows.every(row => object(row) && identity(row.id) && text(row.name)
        && ['local', 'cloud', 'remote'].includes(String(row.kind)) && ['online', 'connecting', 'offline', 'auth-required'].includes(String(row.status)))) throw new Error(ui("电脑连接列表无效"));
      for (const row of rows) kinds.set(row.id as string, row.kind as BackendKind);
      return rows.map(row => ({ id: row.id, name: row.name, kind: row.kind, status: row.status,
        ...(typeof row.error === 'string' ? { error: row.error } : {}) })) as BackendConnection[];
    },
    async desktops(connectionId, signal): Promise<DesktopRecord[]> {
      const data = await invoke('desktops.list', { connectionId }, signal) as OwnerDesktopCatalog;
      if (!object(data) || data.desktopProtocolVersion !== OWNER_DESKTOP_PROTOCOL_VERSION || !text(data.instanceId) || !Array.isArray(data.desktops)
        || !data.desktops.every(row => object(row) && text(row.id) && text(row.name) && typeof row.archived === 'boolean')) throw new Error(ui("桌面目录无效，请重新读取"));
      return data.desktops.map(row => ({ id: row.id, name: row.name, archived: row.archived }));
    },
    async createDesktop(connectionId, input, signal) {
      const data = await invoke('desktops.create', { connectionId, name: input.name }, signal) as OwnerDesktopCreated;
      if (!object(data) || data.desktopProtocolVersion !== OWNER_DESKTOP_PROTOCOL_VERSION || !text(data.instanceId) || !text(data.desktopId)) throw new Error(ui("创建结果未确认，请先重新读取桌面列表"));
      return { id: data.desktopId };
    },
    async openDesktop(target: ConnectedDesktopTarget, signal) {
      const result = await invoke('desktops.open', { ...target }, signal);
      if (!object(result) || result.opened !== true || result.connectionId !== target.connectionId || result.desktopId !== target.desktopId) throw new Error(ui("桌面没有打开，当前草稿已保留"));
    },
    async connect(kind: BackendKind, signal) {
      const link = bridge.client === 'desktop' && kind !== 'cloud' ? await requestComputerLink(signal) : undefined;
      const result = await invoke('connections.connect', { kind, ...(link ? { link } : {}) }, signal);
      if (!object(result) || !identity(result.connectionId)) throw new Error(ui("连接没有完成，请重试"));
      if (result.desktopId !== undefined && !text(result.desktopId)) throw new Error(ui("桌面目录无效，请重新读取"));
      return typeof result.desktopId === 'string' ? { connectionId: result.connectionId, desktopId: result.desktopId } : result.connectionId;
    },
    async reconnect(connectionId, signal) { await invoke('connections.reconnect', { connectionId }, signal); },
    async authorize(connectionId, signal) { const link = bridge.client === 'desktop' && kinds.get(connectionId) === 'remote' ? await requestComputerLink(signal) : undefined; await invoke('connections.authorize', { connectionId, ...(link ? { link } : {}) }, signal); },
    subscribe: bridge.subscribe?.bind(bridge),
  };
}

import { drainOwnerOpeningTickets, ownerOpeningTicket } from './owner-opening';
import { ui } from './ui-copy';
import { defaultWorkbenchClient, type WorkbenchClient } from './api';

function isPrivateOrLocalHostname(rawHost: string): boolean {
  const host = rawHost.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!host) return false;
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return true;
  if (host === '::1' || host === '0:0:0:0:0:0:0:1' || /^(?:fc|fd)[0-9a-f]{2}:/i.test(host)) return true;
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!ipv4) return false;
  const [a, b, c, d] = ipv4.slice(1).map(Number) as [number, number, number, number];
  if ([a, b, c, d].some(n => n < 0 || n > 255)) return false;
  if (a === 169 && b === 254) return false;
  return a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31);
}

export function needsRemotePreview(raw: string, origin: string): boolean {
  let client: URL, target: URL;
  try { client = new URL(origin); target = new URL(raw, origin); } catch { return false; }
  return !isPrivateOrLocalHostname(client.hostname) && ['http:', 'https:'].includes(target.protocol) && isPrivateOrLocalHostname(target.hostname);
}

const ownerFetch = (path: string, init: RequestInit) => fetch(path, init);
export const REMOTE_VIEW_REQUEST_TIMEOUT_MS = 8_000;
export const REMOTE_PREVIEW_REQUEST_TIMEOUT_MS = 45_000;
const TICKET_REUSE_MARGIN_MS = 60_000;
const cachedNoteTickets = new Map<string, { url: string; expiresAt: number }>();

if (typeof window !== 'undefined') {
  window.addEventListener('worka-owner-revoked', () => cachedNoteTickets.clear());
}

function readCachedNoteTicket(noteId: string): string | undefined {
  const entry = cachedNoteTickets.get(noteId);
  if (!entry) return undefined;
  if (entry.expiresAt - Date.now() <= TICKET_REUSE_MARGIN_MS) {
    cachedNoteTickets.delete(noteId);
    return undefined;
  }
  return entry.url;
}

/** The owner host can lose its in-memory ticket before the browser's cached expiry. */
export function discardFailedNoteTicket(noteId: string, frameUrl: URL) {
  if (frameUrl.origin === location.origin && cachedNoteTickets.get(noteId)?.url === frameUrl.pathname) {
    cachedNoteTickets.delete(noteId);
  }
}

function rememberNoteTicket(noteId: string, url: unknown, expiresAt?: unknown): string | undefined {
  if (typeof url !== 'string' || !/^\/remote\/v1\/view\/[A-Za-z0-9_-]{43}\/index\.html$/.test(url)) return undefined;
  const expiry = typeof expiresAt === 'number' && Number.isFinite(expiresAt) ? expiresAt : Date.now() + 10 * 60_000;
  cachedNoteTickets.set(noteId, { url, expiresAt: expiry });
  return url;
}

export function seedOpeningNoteTickets(): number {
  const tickets = drainOwnerOpeningTickets();
  if (!tickets) return 0;
  let seeded = 0;
  for (const [noteId, ticket] of Object.entries(tickets)) {
    if (rememberNoteTicket(noteId, ticket.url, ticket.expiresAt)) seeded++;
  }
  return seeded;
}

/** Covers headers and body, including fetch implementations that ignore abort. */
async function ownerTicket(path: string, body: unknown, signal?: AbortSignal, priority?: RequestInit['priority'], timeoutMs = REMOTE_VIEW_REQUEST_TIMEOUT_MS): Promise<{ url?: unknown }> {
  signal?.throwIfAborted();
  const controller = new AbortController();
  let rejectAborted!: (reason: unknown) => void;
  const aborted = new Promise<never>((_resolve, reject) => { rejectAborted = reject; });
  const abort = (reason: unknown) => { controller.abort(reason); rejectAborted(reason); };
  const onAbort = () => abort(signal!.reason);
  signal?.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => abort(new Error(ui('连接等待超时，请重试'))), timeoutMs);
  try {
    return await Promise.race([aborted, (async () => {
      const response = await ownerFetch(path, { method: 'POST', credentials: 'same-origin', cache: 'no-store', priority, signal: controller.signal,
        headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      if (!response.ok) throw new Error(response.status === 401 ? ui('页面连接已过期，请重新连接') : ui('远程内容暂时不可用，请稍后重试'));
      return await response.json() as { url?: unknown };
    })()]);
  } catch (error) {
    if (signal?.aborted) throw signal.reason;
    if (controller.signal.aborted) throw controller.signal.reason;
    if (error instanceof TypeError) throw new Error(ui('暂时无法连接电脑，请稍后重试'), { cause: error });
    throw error;
  } finally {
    clearTimeout(timer); signal?.removeEventListener('abort', onAbort);
  }
}

export function connectionAssetUrl(source: string, client: WorkbenchClient): string {
  if (client === defaultWorkbenchClient) return source;
  const url = new URL(source, location.href);
  return url.pathname.startsWith('/workbench/') ? client.transport.url(url.pathname.slice('/workbench/'.length) + url.search + url.hash) : source;
}
export async function remoteNoteSource(source: string, client = defaultWorkbenchClient, signal?: AbortSignal, priority?: RequestInit['priority']): Promise<string> {
  signal?.throwIfAborted();
  if (client !== defaultWorkbenchClient) return connectionAssetUrl(source, client);
  if (window.__WORKBENCH__?.remoteOwner) {
    const url = new URL(source, location.href);
    const note = /^\/workbench\/notes\/([^/]+)\/view\/index\.html$/.exec(url.pathname);
    const component = /^\/workbench\/components\/([^/]+)\/view\/index\.html$/.exec(url.pathname);
    if (!note && !component) throw new Error(ui('远程便笺视图地址无效'));
    if (note && window.__WORKBENCH__?.noteRuntimeVersion) {
      const noteId = decodeURIComponent(note[1]!);
      const initial = ownerOpeningTicket(noteId);
      if (initial) rememberNoteTicket(noteId, initial.url, initial.expiresAt);
      const cached = readCachedNoteTicket(noteId);
      if (cached) return cached + url.search + url.hash;
      const result = await ownerTicket('/remote/v1/owner/view', { noteId }, signal, priority) as { url?: unknown; expiresAt?: unknown };
      const valid = rememberNoteTicket(noteId, result.url, result.expiresAt);
      if (!valid) throw new Error(ui('远程便笺视图地址无效'));
      return valid + url.search + url.hash;
    }
    const result = await ownerTicket('/remote/v1/owner/view', note ? { noteId: decodeURIComponent(note[1]!) } : { componentId: decodeURIComponent(component![1]!) }, signal, priority);
    if (typeof result.url !== 'string' || !/^\/remote\/v1\/view\/[A-Za-z0-9_-]{43}\/index\.html$/.test(result.url)) throw new Error(ui('远程便笺视图地址无效'));
    return result.url + url.search + url.hash;
  }
  return source;
}

function isValidRemotePreviewUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (/^\/remote\/v1\/preview\/[A-Za-z0-9_-]{43}\//.test(value)) return true;
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:' && !parsed.username && !parsed.password
      && parsed.pathname === '/_worka/enter' && /^#[A-Za-z0-9_-]{43}$/.test(parsed.hash);
  } catch {
    return false;
  }
}

export async function resolvePreviewUrl(noteId: string, raw: string, client = defaultWorkbenchClient): Promise<string> {
  if (!needsRemotePreview(raw, location.origin)) return raw;
  if(client===defaultWorkbenchClient&&window.__WORKBENCH__?.remoteOwner){
    const result=await ownerTicket('/remote/v1/owner/preview',{noteId,url:raw},undefined,undefined,REMOTE_PREVIEW_REQUEST_TIMEOUT_MS);
    if(!isValidRemotePreviewUrl(result.url))throw new Error(ui('远程预览地址无效'));
    return result.url;
  }
  throw new Error(ui('此连接无法打开本地预览'));
}

import type { DesktopImportResult } from '../desktop-template';
import type { WorkbenchTransport, JsonValue } from './api';
import { DESKTOP_ARCHIVE_MAX_BYTES, DESKTOP_ARCHIVE_REQUEST_ID } from '../desktop-archive-contract';
import { HttpError } from '../http/status-error';

/** Keep the ordinary API's domain error metadata, including provider compatibility details. */
export class DesktopArchiveImportError extends HttpError {
  constructor(status: number, message: string, code?: string, readonly details?: JsonValue) { super(status, message, code); }
}

/** Use the selected carrier. Retry only a rejected authentication, never an ambiguous write. */
async function postDesktopArchive(
  endpoint: 'desktops/import-zip' | 'desktops/stage-zip',
  transport: Pick<WorkbenchTransport, 'fetch' | 'token' | 'refreshSession'>,
  file: File, requestId: string, signal: AbortSignal,
  context: { deviceId: string; locale: string },
): Promise<Record<string, unknown>> {
  signal.throwIfAborted();
  if (file.size < 22 || file.size > DESKTOP_ARCHIVE_MAX_BYTES)
    throw new DesktopArchiveImportError(file.size > DESKTOP_ARCHIVE_MAX_BYTES ? 413 : 400, '请选择 512 MiB 以内的桌面 ZIP 文件');
  if (!DESKTOP_ARCHIVE_REQUEST_ID.test(requestId)) throw new DesktopArchiveImportError(400, '无效导入请求 ID');
  const send = () => {
    signal.throwIfAborted();
    const token = transport.token?.();
    return transport.fetch(`${endpoint}?requestId=${encodeURIComponent(requestId)}`, {
      method: 'POST', body: file, signal,
      headers: { 'content-type': 'application/zip', accept: 'application/json',
        'x-worka-device': context.deviceId, 'x-worka-locale': context.locale,
        ...(token ? { 'x-workbench-token': token } : {}) },
    });
  };
  let response = await send();
  if (response.status === 401 && transport.refreshSession) {
    await response.body?.cancel();
    signal.throwIfAborted();
    await transport.refreshSession();
    response = await send();
  }
  let body: unknown;
  try { body = await response.json(); }
  catch { signal.throwIfAborted(); }
  const result = body && typeof body === 'object' && !Array.isArray(body)
    ? body as { ok?: unknown; data?: unknown; error?: { message?: unknown; code?: unknown; details?: JsonValue } } : undefined;
  if (!response.ok || result?.ok === false) {
    const message = typeof result?.error?.message === 'string' ? result.error.message : '';
    const code = typeof result?.error?.code === 'string' ? result.error.code : undefined;
    // Gateways may return HTML or no body. Keep their actual status (especially
    // 413/401/503), rather than misreporting every such failure as invalid JSON.
    throw new DesktopArchiveImportError(response.ok && !message ? 502 : response.status, message, code, result?.error?.details);
  }
  if (result?.ok !== true || !result.data || typeof result.data !== 'object' || Array.isArray(result.data))
    throw new DesktopArchiveImportError(502, 'ZIP 导入响应无效，请检查桌面列表后重试');
  return result.data as Record<string, unknown>;
}

export async function stageDesktopArchive(
  transport: Pick<WorkbenchTransport, 'fetch' | 'token' | 'refreshSession'>,
  file: File, requestId: string, signal: AbortSignal,
  context: { deviceId: string; locale: string },
): Promise<{ address: string }> {
  const data = await postDesktopArchive('desktops/stage-zip', transport, file, requestId, signal, context);
  if (typeof data.address !== 'string' || !/^zip:sha256:[a-f0-9]{64}$/.test(data.address))
    throw new DesktopArchiveImportError(502, 'ZIP 导入响应无效，请检查桌面列表后重试');
  return { address: data.address };
}

export async function importDesktopArchive(
  transport: Pick<WorkbenchTransport, 'fetch' | 'token' | 'refreshSession'>,
  file: File, requestId: string, signal: AbortSignal,
  context: { deviceId: string; locale: string },
): Promise<DesktopImportResult> {
  const data = await postDesktopArchive('desktops/import-zip', transport, file, requestId, signal, context);
  if (typeof data.id !== 'string' || !data.id)
    throw new DesktopArchiveImportError(502, 'ZIP 导入响应无效，请检查桌面列表后重试');
  return data as unknown as DesktopImportResult;
}

export async function downloadDesktopArchive(
  transport: Pick<WorkbenchTransport, 'fetch' | 'token' | 'refreshSession'>,
  downloadId: string,
  signal?: AbortSignal,
  context?: { deviceId: string; locale: string },
): Promise<Blob> {
  signal?.throwIfAborted();
  if (!DESKTOP_ARCHIVE_REQUEST_ID.test(downloadId)) throw new DesktopArchiveImportError(400, '无效导出下载 ID');
  const send = () => {
    signal?.throwIfAborted();
    const token = transport.token?.();
    return transport.fetch(`desktops/export-zip?downloadId=${encodeURIComponent(downloadId)}`, {
      method: 'GET',
      signal,
      headers: {
        accept: 'application/zip, application/json',
        ...(context ? { 'x-worka-device': context.deviceId, 'x-worka-locale': context.locale } : {}),
        ...(token ? { 'x-workbench-token': token } : {}),
      },
    });
  };
  let response = await send();
  if (response.status === 401 && transport.refreshSession) {
    await response.body?.cancel();
    signal?.throwIfAborted();
    await transport.refreshSession();
    response = await send();
  }
  if (!response.ok) {
    let body: unknown;
    try { body = await response.json(); } catch { signal?.throwIfAborted(); }
    const result = body && typeof body === 'object' && !Array.isArray(body)
      ? body as { error?: { message?: unknown; code?: unknown; details?: JsonValue } } : undefined;
    const message = typeof result?.error?.message === 'string' ? result.error.message : '';
    const code = typeof result?.error?.code === 'string' ? result.error.code : undefined;
    throw new DesktopArchiveImportError(response.status, message, code, result?.error?.details);
  }
  const blob = await response.blob();
  if (blob.size < 22) throw new DesktopArchiveImportError(502, 'ZIP 导出下载不完整，请重试');
  return blob;
}

export const CORE_PACKAGES = ['@deepseek-ai/dsh', '@realiz3r/worka', 'relay-dsh-plugin-codex', 'relay-dsh-plugin-claude'];
export function isCorePackage(name: unknown): boolean { return typeof name === 'string' && (CORE_PACKAGES.includes(name) || name === '@deepseek-ai/cordis' || name.startsWith('@deepseek-ai/dsh-')); }
export function isWorkbenchDocument(url: string, origin: string): boolean {
  try { const parsed = new URL(url); return parsed.origin === origin && parsed.pathname === '/workbench/'; } catch { return false; }
}
/** Native desktop operations, including credential saves, belong to the local main frame only. */
export function canInvokeDesktop(senderIsWindow: boolean, frameIsMain: boolean, url: string, port: number): boolean {
  return senderIsWindow && frameIsMain && isWorkbenchDocument(url, `http://127.0.0.1:${port}`);
}
export function canWriteWorkbenchClipboard(permission: string, details: { isMainFrame: boolean; requestingUrl?: string }, topUrl: string, port: number): boolean {
  const origin = `http://127.0.0.1:${port}`;
  if (permission !== 'clipboard-sanitized-write' || !isWorkbenchDocument(topUrl, origin)) return false;
  if (details.isMainFrame) return isWorkbenchDocument(details.requestingUrl ?? '', origin);
  // Worka admits local note/preview frames. Chromium's iframe permission policy
  // must also delegate writing; reading and non-local frames remain denied.
  try {
    const request = new URL(details.requestingUrl ?? '');
    return request.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(request.hostname);
  } catch { return false; }
}
/** Only the local native conversation frame can request audio input. Note and
 * preview frames, camera requests and every other origin remain excluded. */
export function canUseWorkbenchMicrophone(permission: string, details: {isMainFrame: boolean; requestingUrl?: string; securityOrigin?: string; mediaType?: string; mediaTypes?: string[]}, topUrl: string, port: number): boolean {
  const origin=`http://127.0.0.1:${port}`;
  if(permission!=='media' || details.isMainFrame || !isWorkbenchDocument(topUrl,origin))return false;
  try { const request=new URL(details.requestingUrl ?? ''); if(request.origin!==origin || request.pathname!=='/' || details.securityOrigin && new URL(details.securityOrigin).origin!==origin)return false; }
  catch { return false; }
  if(details.mediaTypes !== undefined) return details.mediaTypes.length===1 && details.mediaTypes[0]==='audio' && (details.mediaType===undefined || details.mediaType==='audio');
  return details.mediaType==='audio';
}
export function isLocalNavigation(url: string, port: number): boolean {
  try { const parsed = new URL(url); return parsed.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname) && parsed.port === String(port); } catch { return false; }
}
export function isExternalUrl(url: string): boolean {
  try { return ['https:', 'http:'].includes(new URL(url).protocol); } catch { return false; }
}

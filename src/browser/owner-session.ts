import { markOwnerPage } from './owner-page-diagnostics';
import { desktopTargetQuery } from '../worka-source-contract';
/** Check the HttpOnly owner cookie with a same-origin request. In particular,
 * QR navigation can omit a SameSite=Strict cookie on its initial request. */
export async function checkOwnerSession(signal?: AbortSignal): Promise<boolean> {
  const request = new AbortController();
  const cancel = () => request.abort();
  signal?.addEventListener('abort', cancel, { once: true });
  if (signal?.aborted) cancel();
  const timeout = setTimeout(cancel, 20_000);
  try {
    const response = await fetch('/remote/v1/owner/status', { credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal: request.signal });
    await response.body?.cancel().catch(() => {});
    if (response.headers.get('x-worka-owner-gateway') !== '1' || ![204, 401].includes(response.status)) throw Error('Owner status unavailable');
    return response.status === 204;
  } finally { clearTimeout(timeout); signal?.removeEventListener('abort', cancel); }
}

/** Every server request has its own authorization lease. This check only clears
 * stale owner UI after revocation; network failures do not prove revocation. */
export function monitorOwnerSession(knownRemote = false): () => void {
  // Local workbenches never probe or redirect through the optional owner gateway.
  if (!knownRemote) return () => {};
  let stopped = false, timer: ReturnType<typeof setTimeout> | undefined;
  let pending: AbortController | undefined;
  const stop = () => { stopped = true; clearTimeout(timer); pending?.abort(); document.removeEventListener('visibilitychange', visible); window.removeEventListener('pageshow', visible); window.removeEventListener('online', visible); };
  const visible = () => { if (document.visibilityState === 'visible' && !pending) { clearTimeout(timer); void check(); } };
  async function check() {
    if (stopped || pending) return;
    const request = new AbortController(); pending = request;
    try {
      const authorized = await checkOwnerSession(request.signal);
      if (stopped || request.signal.aborted) return;
      if (!authorized) {
        markOwnerPage('authorization-lost');
        stop(); document.body.replaceChildren();
        // Clear saved display data before replacing the document. The UI is
        // already gone; a broken storage backend must not trap re-pairing.
        const cleanup: Promise<unknown>[] = [];
        window.dispatchEvent(new CustomEvent('worka-owner-revoked', { detail: { waitUntil: (work: Promise<unknown>) => cleanup.push(work) } }));
        let deadline: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([Promise.allSettled(cleanup), new Promise(resolve => { deadline = setTimeout(resolve, 2500); })]);
        clearTimeout(deadline);
        location.replace('/pair?reason=revoked' + desktopTargetQuery(new URL(location.href)).replace('?', '&'));
      }
    } catch { /* Keep the current page during an outage. */ }
    finally { pending = undefined; if (!stopped) timer = setTimeout(check, 25_000); }
  }
  document.addEventListener('visibilitychange', visible); window.addEventListener('pageshow', visible); window.addEventListener('online', visible);
  void check(); return stop;
}

import { desktopTargetQuery } from '../worka-source-contract';
/** Same-origin owner calls. Use an ordinary controller/timer so the pairing page
 * also works in Safari versions without AbortSignal.any/timeout. */
export async function ownerRequest<T>(path: string, input: unknown, token?: string, signal?: AbortSignal): Promise<T> {
  const request = new AbortController();
  const cancel = () => request.abort();
  signal?.addEventListener('abort', cancel, { once: true });
  if (signal?.aborted) cancel();
  const timer = setTimeout(cancel, 15_000);
  try {
    const response = await fetch(path, {
      method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
      headers: { 'content-type': 'application/json', 'x-worka-remote-protocol': '1', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(input), signal: request.signal,
    });
    if (response.status === 204) return {} as T;
    const value = await response.json().catch(() => undefined);
    if (!response.ok || !value || value.ok !== true) {
      const code = response.status === 401 ? 'unauthorized' : response.status === 410 ? 'expired' : value?.error?.code ?? 'unavailable';
      throw Object.assign(new Error('Owner request failed'), { code });
    }
    return value.data as T;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
  }
}

const pairingStorageKey = 'worka:owner-pairing';
const invitationStorageKey = `${pairingStorageKey}:invitation`;
export type PendingPairing = { invitation: string; attempt: string; token?: string }
  | { invitation?: undefined; attempt?: undefined; token: string };

export function validDeviceToken(value: unknown): value is string {
  return typeof value === 'string' && /^wa_device\.[a-f0-9-]{36}\.[A-Za-z0-9_-]{43}$/.test(value);
}
export function pairingForInvitation(invitation: string, pending?: PendingPairing): PendingPairing | undefined {
  if (!invitation) return;
  if (pending?.invitation === invitation) return pending;
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const attempt = btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return { invitation, attempt };
}
export function storedPairing(): PendingPairing | undefined {
  try {
    const saved = window.sessionStorage.getItem(pairingStorageKey);
    if (validDeviceToken(saved)) return { token: saved };
    if (saved) {
      const value: unknown = JSON.parse(saved);
      if (value && typeof value === 'object') {
        const token = 'token' in value && validDeviceToken(value.token) ? value.token : undefined;
        if ('invitation' in value && typeof value.invitation === 'string' && 'attempt' in value && typeof value.attempt === 'string'
          && /^[A-Za-z0-9_-]{43}$/.test(value.attempt)) return { invitation: value.invitation, attempt: value.attempt, token };
        if (token) return { token };
      }
    }
    return pairingForInvitation(window.sessionStorage.getItem(invitationStorageKey) ?? '');
  } catch { return; }
}
export function rememberPairing(value?: PendingPairing) {
  try {
    if (value) window.sessionStorage.setItem(pairingStorageKey, JSON.stringify(value));
    else window.sessionStorage.removeItem(pairingStorageKey);
    window.sessionStorage.removeItem(invitationStorageKey);
  } catch { /* This tab can still recover in memory if storage is unavailable. */ }
}
export function readInvitation(): string | null {
  if (location.pathname !== '/pair' || !location.hash) return null;
  const hash = location.hash.slice(1);
  // Remove the secret before rendering or making any network request.
  window.history.replaceState(null, '', location.pathname + desktopTargetQuery(new URL(location.href)));
  try { return decodeURIComponent(hash); } catch { return ''; }
}
export function pairingFailure(cause: unknown): 'expired' | 'unavailable' {
  return ['unauthorized', 'expired', 'forbidden'].includes((cause as { code?: string } | null)?.code ?? '') ? 'expired' : 'unavailable';
}

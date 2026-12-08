import { defaultWorkbenchClient, type WorkbenchClient } from './api';
import { ui } from './ui-copy';
import type { ConnectionGateway, BackendKind } from './connection-directory';
import { currentSource, currentSourceKind } from './source-bootstrap';
import { WORKA_CLOUD_PORTAL, pairingEntry } from '../worka-source-contract';
import { isWorkbenchOnline, subscribeStartup } from './startup-state';

export interface BrowserConnectionRequest { kind: BackendKind; signal?: AbortSignal; navigate(url: string): void; reject(error: Error): void }
export function browserConnectionGateway(client: WorkbenchClient = defaultWorkbenchClient): ConnectionGateway {
  const source = currentSource();
  return {
    currentConnectionId: client.transport.connectionId,
    async list() { return [{ id: client.transport.connectionId, name: source?.name ?? (currentSourceKind() === 'remote' ? ui("我的电脑") : ui("这台电脑")), kind: currentSourceKind(), status: client === defaultWorkbenchClient && !isWorkbenchOnline() ? 'offline' : 'online', transport:client.transport.carrier?.getSnapshot() }]; },
    subscribe(listener) {
      const carrier = client.transport.carrier?.subscribe(listener);
      const startup = client === defaultWorkbenchClient ? subscribeStartup(listener) : undefined;
      return () => { carrier?.(); startup?.(); };
    },
    async connect(kind, signal) {
      signal?.throwIfAborted();
      return new Promise<string>((_resolve, reject) => {
        const fail = (error: Error) => { signal?.removeEventListener('abort', abort); reject(error); };
        const abort = () => fail(new DOMException('Cancelled', 'AbortError'));
        signal?.addEventListener('abort', abort, { once: true });
        window.dispatchEvent(new CustomEvent<BrowserConnectionRequest>('worka-connect-source', { detail: {
          kind, signal, reject: fail, navigate(value) {
            signal?.throwIfAborted();
            const url = kind === 'cloud' ? WORKA_CLOUD_PORTAL + '/enter' : pairingEntry(value);
            location.assign(url);
          },
        } }));
      });
    },
    async reconnect(_id, signal) {
      signal?.throwIfAborted();
      await client.transport.refreshSession?.();
      signal?.throwIfAborted();
      // A read proves reachability; never replay a write or discard the live document.
      await client.rpc('desktop.list', {}, { signal: signal ?? AbortSignal.timeout(15_000) });
      signal?.throwIfAborted();
      client.reconnectResourceConnection();
      return 'retained';
    },
    async authorize() { location.reload(); },
  };
}

export function requestComputerLink(signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const cleanup = () => signal?.removeEventListener('abort', abort);
    const abort = () => { cleanup(); reject(new DOMException('Cancelled', 'AbortError')); };
    signal?.addEventListener('abort', abort, { once: true });
    window.dispatchEvent(new CustomEvent<BrowserConnectionRequest>('worka-connect-source', { detail: {
      kind: 'remote', signal, reject(error) { cleanup(); reject(error); },
      navigate(value) { const link = pairingEntry(value); signal?.throwIfAborted(); cleanup(); resolve(link); },
    } }));
  });
}

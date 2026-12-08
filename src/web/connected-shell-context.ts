import { createContext, useContext } from 'react';
import type { WorkbenchClient } from './api';
import type { BackendConnection, BackendKind, ConnectedDesktop, ConnectedDesktopTarget } from './connection-directory';
import { currentSource, currentSourceKind } from './source-bootstrap';
export interface ConnectedShell {
  connections: BackendConnection[];
  desktops: ConnectedDesktop[];
  /** Verified persisted core projections for the currently loaded source only. */
  savedDesktops?: ConnectedDesktopTarget[];
  currentConnectionId: string;
  visibleDesktops?: ConnectedDesktopTarget[];
  loading: boolean;
  error?: string;
  canConnect: boolean;
  ownerNavigation: boolean;
  openConnections(): void;
  connectionActivity?: { kind: BackendKind; message: string };
  cancelConnect(): void;
  createDesktop(connectionId: string, name?: string): Promise<void>;
  select(target: ConnectedDesktopTarget): Promise<void>;
  refresh(): Promise<void>;
  client(id: string): Promise<WorkbenchClient>;
  connect(kind: BackendKind): Promise<boolean>;
  reconnect(id: string): Promise<void>;
  authorize(id: string): Promise<void>;
  saveVisible(targets: ConnectedDesktopTarget[]): Promise<void>;
  registerNavigation(value: { cancel(): void; currentDesktop(): string; beforeLeave(): Promise<void>; resume(): void; switchDesktop(id: string): Promise<void> }): () => void;
}
export const ConnectedShellContext = createContext<ConnectedShell | undefined>(undefined);
export const useConnectedShell = () => useContext(ConnectedShellContext);

/** Share the current connection's presentation boundary across menu entries.
 * A remote page cannot become a local owner through an unresolved directory. */
export function useCurrentConnectionKind(): BackendKind | undefined {
  const connected = useConnectedShell();
  const source = currentSource(), bootstrap = currentSourceKind();
  if (window.__WORKBENCH__?.remoteOwner === true || bootstrap === 'remote') return 'remote';
  if (!connected) return bootstrap;
  const selected = connected.connections.find(row => row.id === connected.currentConnectionId);
  if (selected) return selected.kind;
  if (connected.currentConnectionId === source?.id) return bootstrap;
  if (connected.currentConnectionId === 'local' && bootstrap === 'local') return 'local';
  return undefined;
}

/** Browser-safe contracts. No account, billing, database or sandbox dependency. */
export const REMOTE_ACCESS_PROTOCOL_VERSION = 1;

export type RemoteAccessErrorCode =
  | 'unauthorized' | 'forbidden' | 'expired' | 'not-found'
  | 'invalid-input' | 'capacity' | 'closed' | 'protocol-mismatch' | 'unavailable' | 'conflict';

export class RemoteAccessError extends Error {
  constructor(readonly code: RemoteAccessErrorCode, message: string) {
    super(message);
    this.name = 'RemoteAccessError';
  }
}

export function assertRemoteProtocol(version: unknown): void {
  if (version !== REMOTE_ACCESS_PROTOCOL_VERSION)
    throw new RemoteAccessError('protocol-mismatch', '远程连接协议不兼容，请更新客户端');
}

/** A grant names declared projections/actions, never arbitrary RPC methods or state refs. */
export interface NoteShareScope {
  readonly noteId: string;
  /** Host-derived binding to the active code and authored sharing projection. */
  readonly noteVersion?: string;
  readonly queries: readonly string[];
  readonly actions: readonly string[];
  readonly previews: boolean;
  /** Owner-selected fixed recipient. Keep this binding on the resource host;
   * visitor operations name the shared note, never a target session. */
  readonly contextSessionId?: string;
}

export interface OwnerDevice {
  readonly id: string;
  readonly label: string;
  readonly createdAt: number;
}

export type RemoteJson = null | boolean | number | string | RemoteJson[] | { [key: string]: RemoteJson };

/** URL selection is only an identifier for a live same-note managed preview,
 * never permission to proxy arbitrary destinations. */
export type RemotePreviewSelection={key:string}|{url:string};
/** The visitor protocol has no arbitrary RPC, state ref or session target. */
export type RemoteOperation =
  | { kind: 'note'; noteId: string }
  | { kind: 'view'; noteId: string }
  | { kind: 'query'; noteId: string; name: string; input: RemoteJson }
  | { kind: 'action'; noteId: string; name: string; input: RemoteJson; requestId: string }
  | ({ kind: 'preview'; noteId: string } & RemotePreviewSelection)
  | { kind: 'context'; noteId: string; requestId: string; input: RemoteJson };

export interface NoteShare {
  readonly id: string;
  readonly scope: NoteShareScope;
  readonly createdAt: number;
  readonly revision: number;
  readonly enabled: boolean;
}

export type RemotePrincipal =
  | { readonly kind: 'owner-device'; readonly workspaceId: string; readonly deviceId: string }
  | { readonly kind: 'share'; readonly workspaceId: string; readonly shareId: string;
      readonly revision: number; readonly scope: NoteShareScope };

export type RemoteAccessRequest =
  | { readonly kind: 'workspace' }
  | { readonly kind: 'note'; readonly noteId: string }
  | { readonly kind: 'view'; readonly noteId: string }
  | { readonly kind: 'query'; readonly noteId: string; readonly name: string }
  | { readonly kind: 'action'; readonly noteId: string; readonly name: string }
  | { readonly kind: 'preview'; readonly noteId: string }
  | { readonly kind: 'context'; readonly noteId: string };

/** A precondition, not a substitute for domain checks (especially preview/action targets). */
export function permitsRemoteRequest(principal: RemotePrincipal, request: RemoteAccessRequest): boolean {
  if (principal.kind === 'owner-device') return true;
  if (request.kind === 'workspace' || request.noteId !== principal.scope.noteId) return false;
  switch (request.kind) {
    case 'note': case 'view': return true;
    case 'query': return principal.scope.queries.includes(request.name);
    case 'action': return principal.scope.actions.includes(request.name);
    case 'preview': return principal.scope.previews;
    case 'context': return !!principal.scope.contextSessionId;
    default: return false;
  }
}

import { HttpError } from './http/status-error';
import type { Caller } from './application/contracts';
import type { CoreStore } from './core/store';
import { sessionParentId } from './service-helpers';

type DesktopCore = Pick<CoreStore, 'getSession' | 'getNote'> & Partial<Pick<CoreStore, 'readRecord'>>;
type DesktopScope = {desktopId?: string; workspace: boolean; additional: Set<string>};
const dispatchScopes = new WeakMap<Caller, {promise?: Promise<DesktopScope>}>();

/** Resolve only host-owned identities; workspace and update scope are not RPC input. */
async function resolveDesktopScope(core: DesktopCore, caller: Caller): Promise<DesktopScope> {
  const scope: DesktopScope = {workspace:false, additional:new Set()};
  if (caller.kind === 'action' && caller.noteId) {
    scope.desktopId = (await core.getNote(caller.noteId))?.value.desktopId;
    return scope;
  }
  if (caller.kind !== 'agent' || !caller.sessionId) return scope;
  let id: string | undefined = caller.sessionId;
  const seen = new Set<string>();
  while (id && !seen.has(id)) {
    seen.add(id);
    const session = (await core.getSession(id))?.value;
    if (!session) break;
    scope.workspace ||= session.scope === 'workspace';
    scope.desktopId ??= session.desktopId ?? session.recommendationDesktopId ?? (session.noteId ? (await core.getNote(session.noteId))?.value.desktopId : undefined)
      ?? (session.skillConnectionId ? (await core.readRecord?.<{desktopId?:string}>('connections', session.skillConnectionId))?.value.desktopId : undefined);
    const update = await core.readRecord?.<{itemId?:string}>('records', `updates:session:${id}`);
    const repair = await core.readRecord?.<{noteIds?:string[]}>('records', `updates:repair:${id}`);
    for (const noteId of [update?.value.itemId, ...(repair?.value.noteIds ?? [])]) if (noteId) {
      const desktop = (await core.getNote(noteId))?.value.desktopId;
      if (desktop) scope.additional.add(desktop);
    }
    id = sessionParentId(session);
  }
  return scope;
}

/** Cache a resolution only for this host-created dispatch caller. */
export function beginDesktopResolution(core: DesktopCore, caller: Caller) {
  dispatchScopes.set(caller, {});
}
const resolvedScope = (core: DesktopCore, caller: Caller) => {
  const entry = dispatchScopes.get(caller);
  return entry ? entry.promise ??= resolveDesktopScope(core, caller) : resolveDesktopScope(core, caller);
};
export async function callerDesktop(core: DesktopCore, caller: Caller): Promise<string | undefined> {
  return (await resolvedScope(core, caller)).desktopId;
}
export async function isWorkspaceCaller(core: DesktopCore, caller: Caller): Promise<boolean> {
  return (await resolvedScope(core, caller)).workspace;
}

/** Cross-desktop calls remain separate, except host-owned workspace/update scopes. */
export async function requireSameDesktop(core: DesktopCore, caller: Caller, desktopId?: string): Promise<void> {
  if (caller.kind !== 'agent' && !(caller.kind === 'action' && caller.noteId)) return;
  const source = await resolvedScope(core, caller);
  if (source.workspace) return;
  if (!desktopId || desktopId !== source.desktopId && !source.additional.has(desktopId)) throw new HttpError(403, '对象不属于当前桌面');
}

/** Notes whose configuration or state a store ref names; a shared state ref names every note using it. */
export async function storeRefNotes(ref: string, core: Pick<CoreStore, 'listNotes'>): Promise<string[]> {
  const { noteConfigRef } = await import('@dsh-workbench/runtime/internal');
  ref = ref.trim();
  return (await core.listNotes()).filter(row => row.value.stateRef === ref || noteConfigRef(row.value.id) === ref).map(row => row.value.id);
}

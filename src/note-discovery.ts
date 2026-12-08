import { type NoteCapabilities, type NoteInterfaceDirectory, type NoteInterfaceDetail } from '@dsh-workbench/runtime/internal';
import { readableExecutableContract } from './note-capabilities';
import { compactCapabilities, capabilityDetail, privateLast } from './capability-discovery';
import { callerDesktop, isWorkspaceCaller, requireSameDesktop } from './note-control';
import type { DispatchContext, DispatchRequest } from './dispatch/types';
import { noteHref } from '@dsh-workbench/runtime';
import { stat, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { HttpError } from './http/status-error';

export async function noteRoutePatterns(noteId: string, source?: string): Promise<string[]> {
  if (!source) return [];
  try {
    const content = await readFile(resolve(source, 'routes.tsx'), 'utf8');
    const base = noteHref(noteId);
    const prefix = base.endsWith('/') ? base.slice(0, -1) : base;
    const routes: string[] = [];
    for (const match of content.matchAll(/\bpath:\s*['"]([^'"]+)['"]/g)) {
      const path = match[1]!;
      if (path !== '*' && path.includes(':')) routes.push(`${prefix}/${path}`);
    }
    return [...new Set(routes)];
  } catch {
    return [];
  }
}

/** Visibility documents normal ownership; all capabilities remain discoverable. */
async function interfaces(request: DispatchContext, noteId: string, connectionId?: string) {
  const resolved = connectionId ? request.service.skillSources.resolveNoteId(connectionId, noteId) : noteId;
  const note = (await request.service.core.getNote(resolved))?.value;
  if (!note) throw new HttpError(404, '找不到便笺');
  await requireSameDesktop(request.service.core, request.caller, note.desktopId);
  const contract = readableExecutableContract(note);
  const capabilities: NoteCapabilities = contract ? {actions: privateLast(contract.actions), queries: privateLast(contract.queries), events: privateLast(contract.events)} : { actions: [], queries: [], events: [] };
  return { noteId: resolved, name: note.name, ...(typeof note.purpose === 'string' && note.purpose ? { description: note.purpose } : {}), codeVersion: note.codeVersion ?? null, capabilities };
}
async function directory(request: DispatchContext, noteId: string, connectionId?: string): Promise<NoteInterfaceDirectory> {
  const result = await interfaces(request, noteId, connectionId);
  const note = (await request.service.core.getNote(result.noteId))?.value;
  const source = note?.codePath;
  let routeSource: NoteInterfaceDirectory['routeSource'];
  if (source) for (const path of ['routes.tsx', 'expanded.tsx', 'view.tsx']) {
    try { if ((await stat(resolve(source, path))).isFile()) { routeSource = { directory: source, path }; break; } }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  return { ...result, href: noteHref(result.noteId), ...(routeSource ? {routeSource} : {}), capabilities: compactCapabilities(result.capabilities, { noteId: result.noteId }) };
}
export function describeNoteInterfaces(request: DispatchRequest<'note.describe'>) {
  return directory(request, request.input.noteId);
}
export async function readNoteInterface(request: DispatchRequest<'note.interface'>): Promise<NoteInterfaceDetail> {
  const result = await interfaces(request, request.input.noteId);
  const rawKind = request.input.kind;
  const kind = rawKind === 'action' ? 'actions' : rawKind === 'query' ? 'queries' : rawKind === 'event' ? 'events' : rawKind;
  return { noteId: result.noteId, codeVersion: result.codeVersion,
    capability: capabilityDetail(result.capabilities, { kind, name: request.input.name }) };
}

/** Agent discovery is limited to the caller's desktop. */
export async function discoveryDesktop(request: DispatchContext, requested?: string): Promise<string | undefined> {
  if (request.caller.kind !== 'agent' && !(request.caller.kind === 'action' && request.caller.noteId)) return requested;
  if (await isWorkspaceCaller(request.service.core, request.caller)) return requested;
  const desktopId = await callerDesktop(request.service.core, request.caller);
  if (!desktopId || requested && requested !== desktopId) throw new HttpError(403, '对象不属于当前桌面');
  return desktopId;
}

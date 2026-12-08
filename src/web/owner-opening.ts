import {
  OWNER_OPENING_ELEMENT,
  type OwnerCompactItemPreview,
  type OwnerCompactPicture,
  type OwnerDesktopOpening,
  type OwnerOpeningDocument,
} from '../workbench-bootstrap';
import type { ResourceRequest } from '../resources/types';

let opening: OwnerDesktopOpening | undefined;
let openingActive = false;

const DESKTOP_SCOPED_RESOURCES = new Set([
  'desktop.notes',
  'desktop.layouts',
  'desktop.activity',
  'desktop.sessions',
  'desktop.readiness',
]);

export function readOwnerOpening() {
  const data = document.getElementById(OWNER_OPENING_ELEMENT);
  if (!data) return;
  try {
    const payload = JSON.parse(data.textContent ?? '') as OwnerOpeningDocument;
    if (!payload.desktop || typeof payload.desktop.desktopId !== 'string' || !payload.desktop.resources || !payload.desktop.views) {
      throw new Error('Invalid opening document');
    }
    opening = payload.desktop;
    openingActive = true;
    return payload.bootstrap;
  } catch {
    clearOwnerOpening();
  } finally {
    data.remove();
  }
}

export function seedOwnerOpening(desktop: OwnerDesktopOpening | undefined) {
  if (!desktop || typeof desktop.desktopId !== 'string' || !desktop.resources || !desktop.views) return;
  if (!opening) {
    opening = desktop;
    openingActive = true;
  }
}

export function consumeOwnerOpeningHomeSession(desktopId?: string, expectedSessionId?: string) {
  const homeSession = opening?.homeSession;
  if (!opening || !homeSession || typeof homeSession.sessionId !== 'string' || !homeSession.sessionId) return undefined;
  if (desktopId && desktopId !== opening.desktopId) return undefined;
  if (expectedSessionId && expectedSessionId !== homeSession.sessionId) return undefined;
  delete opening.homeSession;
  return homeSession;
}

let hintState: { scheme?: 'light' | 'dark'; warm?: boolean; desktopId?: string; shellVersion?: string } = {};

export function readOpeningHintShellVersion(): string | undefined {
  if (typeof document === 'undefined') return undefined;
  for (const part of document.cookie.split(';')) {
    const trimmed = part.trim();
    if (!trimmed.startsWith('worka_opening_hint=')) continue;
    try {
      const params = new URLSearchParams(decodeURIComponent(trimmed.slice('worka_opening_hint='.length)));
      const v = params.get('v');
      if (v && /^[a-f0-9]{16,64}$/.test(v)) return v;
    } catch {}
  }
  return undefined;
}

export function updateOpeningHintCookie(patch: { scheme?: 'light' | 'dark'; warm?: boolean; desktopId?: string; shellVersion?: string }) {
  if (typeof document === 'undefined') return;
  const next = { ...hintState, ...patch };
  if (next.scheme === hintState.scheme && next.warm === hintState.warm && next.desktopId === hintState.desktopId && next.shellVersion === hintState.shellVersion) return;
  hintState = next;
  try {
    const params = new URLSearchParams();
    if (next.scheme) params.set('s', next.scheme);
    if (next.warm) params.set('w', '1');
    if (next.desktopId) params.set('d', next.desktopId);
    if (next.shellVersion) params.set('v', next.shellVersion.slice(0, 16));
    const secure = typeof location !== 'undefined' && location.protocol === 'https:' ? '; Secure' : '';
    document.cookie = `worka_opening_hint=${encodeURIComponent(params.toString())}; Path=/workbench; Max-Age=2592000; SameSite=Lax${secure}`;
  } catch {}
}

export function ownerOpeningResource(request: ResourceRequest) {
  if (!opening) return;
  if (request.name === 'note.readiness') {
    const input = request.input;
    if (!input || typeof input !== 'object' || Array.isArray(input) || typeof input.noteId !== 'string') return;
    const list = opening.resources['desktop.readiness'];
    if (!Array.isArray(list)) return;
    return list.find(entry => entry && typeof entry === 'object' && !Array.isArray(entry) && (entry as { noteId?: unknown }).noteId === input.noteId);
  }
  if (!Object.hasOwn(opening.resources, request.name)) return;
  if (DESKTOP_SCOPED_RESOURCES.has(request.name)) {
    const input = request.input;
    if (!input || typeof input !== 'object' || Array.isArray(input) || input.desktopId !== opening.desktopId) return;
  }
  return opening.resources[request.name];
}

export function ownerOpeningDesktopId(): string | undefined {
  return opening?.desktopId;
}

export function ownerOpeningHomeEnabled(): boolean | undefined {
  return opening?.homeEnabled;
}

export function ownerOpeningModelReady(): boolean | undefined {
  return opening?.modelReady;
}

export function ownerOpeningCompactItems(noteId: string): readonly OwnerCompactItemPreview[] | undefined {
  if (!opening?.compactItems || !Object.hasOwn(opening.compactItems, noteId)) return;
  return opening.compactItems[noteId];
}

export function ownerOpeningCompactPicture(desktopId: string, noteId: string, colorScheme: 'light' | 'dark'): OwnerCompactPicture | undefined {
  if (!opening || opening.desktopId !== desktopId || !opening.compactPictures || !Object.hasOwn(opening.compactPictures, noteId)) return;
  const pair = opening.compactPictures[noteId];
  return colorScheme === 'dark' ? (pair?.dark ?? pair?.light) : (pair?.light ?? pair?.dark);
}

export function ownerOpeningTicket(noteId: string) {
  if (!opening || !Object.hasOwn(opening.views, noteId)) return;
  const ticket = opening.views[noteId];
  delete opening.views[noteId];
  return ticket;
}

export function drainOwnerOpeningTickets(): Record<string, import('../workbench-bootstrap').OwnerViewTicket> | undefined {
  if (!opening?.views) return undefined;
  const entries = Object.entries(opening.views);
  if (!entries.length) return undefined;
  const copy = Object.fromEntries(entries);
  opening.views = {};
  return copy;
}

export function finishOwnerOpening() {
  const wasActive = openingActive;
  openingActive = false;
  if (typeof document !== 'undefined') {
    document.getElementById('worka-desktop-opening')?.remove();
    const root = document.getElementById('root');
    if (root) root.hidden = false;
  }
  return Boolean(wasActive && opening && Object.keys(opening.views).length);
}

export function clearOwnerOpening() {
  opening = undefined;
  finishOwnerOpening();
}

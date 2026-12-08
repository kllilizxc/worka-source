import type { IncomingMessage } from 'node:http';
import type { CoreStore } from '../core/store';
import { textKey } from '../core/note-documents';
import type { DesktopRecord } from '../core/types';
import type { HomeSettings } from '../home-settings';
import { mobileNoteOrder, mobileNoteReadingOrder } from '../mobile-note-order';
import type { ModelSettingsStatus } from '../model-settings-contract';
import { readNotePictureCompact } from '../note-picture-store';
import type { NoteSummary } from '../protocol';
import type { ResourceRegistry } from '../resources/registry';
import type { ResourceValue } from '../resources/types';
import {
  OWNER_OPENING_ELEMENT,
  type OwnerCompactItemPreview,
  type OwnerCompactPicture,
  type OwnerDesktopOpening,
  type OwnerOpeningDocument,
  type OwnerViewTicket,
} from '../workbench-bootstrap';
import { validDesktopTarget } from '../worka-source-contract';

const FIRST_SCREEN_NOTES = 6;
const MAX_COMPACT_ITEM_NOTES = 12;
const OPENING_BYTE_LIMIT = 110 * 1024;
const OPENING_PICTURE_BUDGET = 40 * 1024;
const SINGLE_PICTURE_BASE64_LIMIT = 28 * 1024;

export interface OwnerOpeningAccess {
  signal: AbortSignal;
  dataRoot?: string;
  issueView?: (noteId: string, signal: AbortSignal) => Promise<OwnerViewTicket>;
  dispatch?: (method: string, input: Record<string, unknown>, caller?: { kind: 'user' }, signal?: AbortSignal) => Promise<unknown>;
  core?: Pick<CoreStore, 'readRecord' | 'queryRecords'>;
  skipPictures?: boolean;
  skipCompactItems?: boolean;
  preferredScheme?: 'light' | 'dark';
  includeHomeSession?: boolean;
}

export const OPENING_HINT_COOKIE = 'worka_opening_hint';

export interface OpeningClientHint {
  scheme?: 'light' | 'dark';
  warm?: boolean;
  desktopId?: string;
}

export function parseOpeningClientHint(request: Pick<IncomingMessage, 'headers'>): OpeningClientHint {
  const result: OpeningClientHint = {};
  const chScheme = request.headers['sec-ch-prefers-color-scheme'];
  if (chScheme === 'dark' || chScheme === 'light') result.scheme = chScheme;
  const rawCookie = request.headers.cookie;
  if (typeof rawCookie === 'string') {
    for (const part of rawCookie.split(';')) {
      const trimmed = part.trim();
      if (!trimmed.startsWith(`${OPENING_HINT_COOKIE}=`)) continue;
      try {
        const params = new URLSearchParams(decodeURIComponent(trimmed.slice(OPENING_HINT_COOKIE.length + 1)));
        const s = params.get('s');
        if (s === 'light' || s === 'dark') result.scheme = s;
        if (params.get('w') === '1') result.warm = true;
        const d = params.get('d');
        if (d && validDesktopTarget(d)) result.desktopId = d;
      } catch {}
    }
  }
  return result;
}

export interface RenderOwnerOpeningOptions {
  staticAssetOrigin?: string;
  assetIntegrity?: ReadonlyMap<string, string>;
}

export function isMobileOwnerOpening(request: IncomingMessage): boolean {
  const dest = request.headers['sec-fetch-dest'];
  if (dest === 'serviceworker' || dest === 'empty') return false;
  return dest === 'document'
    || request.headers['sec-ch-ua-mobile'] === '?1'
    || /Android|iPhone|iPad|iPod|Mobile|Tablet/i.test(request.headers['user-agent'] ?? '');
}

function modelStatusReady(status: ModelSettingsStatus | undefined): boolean | undefined {
  if (!status || typeof status.modelSelected !== 'boolean' || !status.defaultModel || !status.catalog) return undefined;
  if (!status.modelSelected) return false;
  const provider = status.defaultModel.provider;
  if (provider === 'deepseek-official') return status.deepseek;
  if (provider === 'relay-codex') return status.codex;
  if (provider === 'relay-claude') return status.claude;
  if (status.providers && Object.hasOwn(status.providers, provider)) return status.providers[provider] === true;
  return status.catalog.groups.some(group => group.id === provider && group.models.length > 0);
}

export async function readNoteCompactItems(
  core: Pick<CoreStore, 'readRecord' | 'queryRecords'>,
  noteId: string,
): Promise<OwnerCompactItemPreview[] | undefined> {
  const manifest = await core.readRecord<{ dataVersion?: string; generation?: string; collections?: Record<string, unknown> }>(
    'note_db',
    `${noteId}/$documents/model`,
  ).catch(() => undefined);
  const collections = manifest?.value?.collections ? Object.keys(manifest.value.collections) : [];
  const generation = manifest?.value?.generation ?? manifest?.value?.dataVersion;
  if (!generation || !collections.length) return undefined;
  const items: OwnerCompactItemPreview[] = [];
  for (const collection of collections.slice(0, 3)) {
    if (items.length >= 4) break;
    const prefix = `${noteId}/$documents/${textKey(generation)}/${textKey(collection)}/r/`;
    const page = await core.queryRecords<{ value?: Record<string, unknown> }>('note_db', { prefix, limit: 4 }).catch(() => undefined);
    for (const row of page?.rows ?? []) {
      if (items.length >= 4) break;
      const doc = row.value?.value;
      if (!doc || typeof doc !== 'object') continue;
      const rawTitle = [doc.title, doc.name, doc.summary, doc.label, doc.text, doc.subject, doc.question]
        .find((candidate): candidate is string => typeof candidate === 'string' && candidate.trim().length > 0);
      if (!rawTitle) continue;
      const done = doc.done === true || doc.completed === true || doc.status === 'done' || doc.status === 'completed';
      const rawStatus = typeof doc.status === 'string' && !done && doc.status !== 'pending' && doc.status !== 'todo'
        ? doc.status.slice(0, 24)
        : undefined;
      items.push({
        title: rawTitle.trim().replace(/\s+/g, ' ').slice(0, 96),
        ...(done ? { done: true } : {}),
        ...(rawStatus ? { badge: rawStatus } : {}),
      });
    }
  }
  return items.length ? items : undefined;
}

function raceWithSignal<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error('Aborted'));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error('Aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(
      value => { signal.removeEventListener('abort', onAbort); resolve(value); },
      error => { signal.removeEventListener('abort', onAbort); reject(error); },
    );
  });
}

/** Uses the same authorised resource projections as the interactive desktop. */
export async function readOwnerDesktopOpening(
  resources: Pick<ResourceRegistry, 'read'>, workspace: string, target: string | null,
  access: OwnerOpeningAccess,
): Promise<OwnerDesktopOpening | undefined> {
  const signal = AbortSignal.any([access.signal, AbortSignal.timeout(2_500)]);
  const scope = { workspace, access: 'user' };
  const read = async (name: string, input: ResourceValue = {}) => {
    try {
      const result = await raceWithSignal(resources.read({ name, input }, scope, signal), signal);
      return !result.error ? result.data : undefined;
    } catch {
      return undefined;
    }
  };
  const call = async <T>(method: string, input: Record<string, unknown> = {}, timeoutMs = 300): Promise<T | undefined> => {
    if (!access.dispatch) return undefined;
    const callSignal = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
    try {
      return await raceWithSignal(access.dispatch(method, input, { kind: 'user' }, callSignal) as Promise<T>, callSignal);
    } catch {
      return undefined;
    }
  };
  const [directory, info, homeSettings, modelSettings] = await Promise.all([
    read('desktop.list'),
    read('workspace.info'),
    call<HomeSettings>('home.settings.get'),
    call<ModelSettingsStatus>('model.settings.get'),
  ]);
  if (!Array.isArray(directory) || !info) return;
  const desktops = directory as unknown as DesktopRecord[];
  const desktop = validDesktopTarget(target)
    ? desktops.find(item => item.id === target && !item.archived)
    : desktops.find(item => !item.archived);
  if (!desktop) return;
  const input = { desktopId: desktop.id };
  const readOptional = (name: string, input: ResourceValue, timeoutMs: number) =>
    resources.read({ name, input }, scope, AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]))
      .then(res => (!res.error ? res.data : undefined), () => undefined);
  const [notes, layouts, activity, sessionsPayload, readiness] = await Promise.all([
    read('desktop.notes', input),
    read('desktop.layouts', input),
    readOptional('desktop.activity', input, 500),
    readOptional('desktop.sessions', input, 500),
    access.skipCompactItems
      ? Promise.resolve(undefined)
      : readOptional('desktop.readiness', input, 350),
  ]);
  if (!Array.isArray(notes) || !Array.isArray(layouts)) return;
  const visible = (notes as unknown as NoteSummary[]).filter(note => !note.archived && !note.canvasHidden);
  const positions = new Map((layouts as Array<{ id: string; x: number; y: number }>).map(layout => [layout.id, layout]));
  const order = mobileNoteOrder(mobileNoteReadingOrder(visible.map(note => positions.get(note.id) ?? note)), desktop.mobileNoteOrder);
  const notesById = new Map(visible.map(note => [note.id, note]));
  const orderedNotes = order.map(id => notesById.get(id)).filter((note): note is NoteSummary => Boolean(note));
  const first = orderedNotes.slice(0, FIRST_SCREEN_NOTES);

  const infoHomeEnabled = typeof (info as { homeEnabled?: unknown }).homeEnabled === 'boolean'
    ? (info as { homeEnabled: boolean }).homeEnabled
    : undefined;
  const homeEnabled = infoHomeEnabled ?? (typeof homeSettings?.enabled === 'boolean' ? homeSettings.enabled : undefined);
  const modelReady = modelStatusReady(modelSettings);
  const readOpeningThemePicture = async (noteId: string, scheme: 'light' | 'dark'): Promise<OwnerCompactPicture | undefined> => {
    if (!access.dataRoot) return undefined;
    const pic = await readNotePictureCompact(access.dataRoot, noteId, `${scheme}:mobile`)
      .catch(() => readNotePictureCompact(access.dataRoot!, noteId, scheme))
      .catch(() => undefined);
    if (!pic || pic.imageBase64.length > SINGLE_PICTURE_BASE64_LIMIT) return undefined;
    return pic;
  };
  const [compactEntries, ticketPairs, pictureEntries, homeSession] = await Promise.all([
    !access.skipCompactItems && access.core && typeof access.core.readRecord === 'function' && typeof access.core.queryRecords === 'function'
      ? Promise.all(orderedNotes.slice(0, MAX_COMPACT_ITEM_NOTES).map(async note => {
          const preview = await readNoteCompactItems(access.core!, note.id);
          return preview ? [note.id, preview] as const : undefined;
        }))
      : Promise.resolve([]),
    access.issueView
      ? Promise.all(first.filter(note => note.kind === 'view').map(async note => {
          try { return [note.id, await access.issueView!(note.id, signal)] as const; }
          catch { return undefined; }
        }))
      : Promise.resolve([]),
    !access.skipPictures && access.dataRoot
      ? Promise.all(first.filter(note => note.kind === 'view').map(async note => {
          const wantLight = !access.preferredScheme || access.preferredScheme === 'light';
          const wantDark = !access.preferredScheme || access.preferredScheme === 'dark';
          const [lightPic, darkPic] = await Promise.all([
            wantLight ? readOpeningThemePicture(note.id, 'light') : Promise.resolve(undefined),
            wantDark ? readOpeningThemePicture(note.id, 'dark') : Promise.resolve(undefined),
          ]);
          return (lightPic || darkPic) ? [note.id, { ...(lightPic ? { light: lightPic } : {}), ...(darkPic ? { dark: darkPic } : {}) }] as const : undefined;
        }))
      : Promise.resolve([]),
    access.includeHomeSession && homeEnabled === true
      ? call<{ sessionId?: unknown; desktopId?: unknown; paletteId?: unknown; historyUnavailable?: unknown }>(
          'session.prepare',
          desktop.homeSessionId
            ? { desktopId: desktop.id, sessionId: desktop.homeSessionId }
            : { desktopId: desktop.id, creationRequestId: `home:${desktop.id}` },
          600,
        ).then(prepared =>
          prepared && typeof prepared.sessionId === 'string' && prepared.sessionId
            ? {
                sessionId: prepared.sessionId,
                ...(typeof prepared.desktopId === 'string' ? { desktopId: prepared.desktopId } : {}),
                ...(typeof prepared.paletteId === 'string' ? { paletteId: prepared.paletteId } : {}),
                ...(prepared.historyUnavailable === true ? { historyUnavailable: true } : {}),
              }
            : undefined,
        )
      : Promise.resolve(undefined),
  ]);

  const compactItems = Object.fromEntries(compactEntries.filter((entry): entry is readonly [string, OwnerCompactItemPreview[]] => entry !== undefined));
  const views = Object.fromEntries(ticketPairs.filter((pair): pair is readonly [string, OwnerViewTicket] => pair !== undefined));
  const validSessions = sessionsPayload && typeof sessionsPayload === 'object' && !Array.isArray(sessionsPayload) && Array.isArray((sessionsPayload as { sessions?: unknown }).sessions)
    ? sessionsPayload
    : undefined;

  const opening: OwnerDesktopOpening = {
    desktopId: desktop.id,
    desktopName: desktop.name,
    resources: {
      'desktop.list': directory,
      'workspace.info': info,
    },
    cards: first.map(note => ({
      id: note.id,
      title: note.title,
      summary: (note.summary ?? note.purpose ?? compactItems[note.id]?.map(item => `${item.done ? '✓ ' : ''}${item.title}`).join(' · ') ?? '').slice(0, 480),
    })),
    views: {},
    ...(homeEnabled !== undefined ? { homeEnabled } : {}),
    ...(modelReady !== undefined ? { modelReady } : {}),
    ...(homeSession ? { homeSession } : {}),
  };

  let openingBytes = Buffer.byteLength(JSON.stringify(opening));
  if (openingBytes > OPENING_BYTE_LIMIT) return;

  const tryInclude = (apply: () => void, revert: () => void) => {
    apply();
    const candidateBytes = Buffer.byteLength(JSON.stringify(opening));
    if (candidateBytes <= OPENING_BYTE_LIMIT) {
      openingBytes = candidateBytes;
      return true;
    }
    revert();
    return false;
  };

  if (Object.keys(views).length > 0) {
    tryInclude(() => { opening.views = views; }, () => { opening.views = {}; });
  }
  tryInclude(
    () => { opening.resources['desktop.notes'] = notes; opening.resources['desktop.layouts'] = layouts; },
    () => { delete opening.resources['desktop.notes']; delete opening.resources['desktop.layouts']; },
  );
  if (validSessions !== undefined || Array.isArray(activity)) {
    tryInclude(
      () => {
        if (validSessions !== undefined) opening.resources['desktop.sessions'] = validSessions;
        if (Array.isArray(activity)) opening.resources['desktop.activity'] = activity;
      },
      () => { delete opening.resources['desktop.sessions']; delete opening.resources['desktop.activity']; },
    );
  }
  if (Object.keys(compactItems).length > 0 || Array.isArray(readiness)) {
    tryInclude(
      () => {
        if (Object.keys(compactItems).length > 0) opening.compactItems = compactItems;
        if (Array.isArray(readiness)) opening.resources['desktop.readiness'] = readiness;
      },
      () => { delete opening.compactItems; delete opening.resources['desktop.readiness']; },
    );
  }

  // Fill the remaining space in mobile reading order. Each theme can fit independently.
  const pictureJsonLimit = OPENING_BYTE_LIMIT - openingBytes - ',"compactPictures":'.length;
  let compactPictures: NonNullable<OwnerDesktopOpening['compactPictures']> = {};
  let pictureBase64Bytes = 0;
  for (const entry of pictureEntries) {
    if (!entry) continue;
    const [noteId, pair] = entry;
    for (const scheme of ['light', 'dark'] as const) {
      const picture = pair[scheme];
      if (!picture || pictureBase64Bytes + picture.imageBase64.length > OPENING_PICTURE_BUDGET) continue;
      const next = { ...compactPictures, [noteId]: { ...compactPictures[noteId], [scheme]: picture } };
      if (Buffer.byteLength(JSON.stringify(next)) > pictureJsonLimit) continue;
      compactPictures = next;
      pictureBase64Bytes += picture.imageBase64.length;
    }
  }
  if (pictureBase64Bytes) opening.compactPictures = compactPictures;
  access.signal.throwIfAborted();
  return opening;
}

const escaped: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };
const text = (value: string) => value.replace(/[&<>"]/g, character => escaped[character]!);

function rewriteStaticAssetTag(tag: string, attr: 'src' | 'href', options?: RenderOwnerOpeningOptions): string {
  const origin = options?.staticAssetOrigin?.replace(/\/+$/, '');
  if (!origin) return tag;
  const match = new RegExp(`\\b${attr}=(["'])\\.\\/(chunk-[A-Za-z0-9_-]+\\.(?:js|css))\\1`).exec(tag);
  if (!match) return tag;
  const file = match[2]!;
  const integrity = options?.assetIntegrity?.get(`/workbench/${file}`);
  if (!integrity) return tag;
  const rewrittenUrl = `${origin}/workbench/${file}`;
  let next = tag.replace(match[0], `${attr}="${text(rewrittenUrl)}"`);
  if (!/\bcrossorigin\b/i.test(next)) next = next.replace(/\s*\/?\s*>$/, ' crossorigin="anonymous">');
  else next = next.replace(/\bcrossorigin(?:=(["'])[^"']*\1)?/i, 'crossorigin="anonymous"');
  if (!/\bintegrity=/i.test(next)) next = next.replace(/\s*\/?\s*>$/, ` integrity="${text(integrity)}">`);
  return next;
}

/** Inline first-roundtrip owner bootstrap, desktop projections, view tickets,
 * and cached compact textures without rendering a static grid cover stage. */
export function renderOwnerOpening(html: string, opening: OwnerOpeningDocument, options?: RenderOwnerOpeningOptions): string {
  const payload = JSON.stringify(opening).replaceAll('<', '\\u003c');
  return html
    .replace(/<script\b[^>]*\bsrc=["']\.\/chunk-[^"']+["'][^>]*>/gi, script => rewriteStaticAssetTag(script, 'src', options))
    .replace(/<link\b[^>]*\brel=["']modulepreload["'][^>]*>/gi, link => link.includes(' data-worka-opening-preload') ? rewriteStaticAssetTag(link, 'href', options) : '')
    .replace(/<link\b[^>]*\brel=["']stylesheet["'][^>]*>/gi, link => rewriteStaticAssetTag(link, 'href', options))
    .replace('<div id="root"></div>', () => `<div id="root"></div><script type="application/json" id="${OWNER_OPENING_ELEMENT}">${payload}</script>`);
}

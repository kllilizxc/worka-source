import { createHash } from 'node:crypto';
import sharp from 'sharp';
import type { NoteIcon, ThemeCatalog } from '@dsh-workbench/runtime/internal';
import { textKey } from '../core/note-documents';
import type { CoreStore } from '../core/store';
import type { DesktopRecord, JsonValue, NoteRecord } from '../core/types';
import { SerialLanes } from '../execution/serial-lanes';
import { mobileNoteOrder, mobileNoteReadingOrder } from '../mobile-note-order';
import { hasStoredModelContract } from '../note-capabilities';
import { readNotePicture, saveNotePicture, type NotePictureMetadata } from '../note-picture-store';
import {
  OWNER_DESKTOP_PROTOCOL_VERSION,
  type NoteWidgetInput,
  type OwnerNoteWidgetSnapshot,
  type OwnerWidgetIcon,
  type OwnerWidgetNoteCatalog,
  type OwnerWidgetNoteEntry,
  type OwnerWidgetNoteItem,
  type OwnerWidgetPicture,
} from '../owner-desktop-contract';
import type { NoteSummary } from '../protocol';
import type { ResourceRegistry } from '../resources/registry';
import type { ResourceValue } from '../resources/types';
import { captureLiveCompactPictures, type LaunchBrowser } from '../runtime/compact-check';

const MAX_CATALOG_NOTES = 128;
const MAX_WIDGET_ITEMS = 6;
const MAX_PICTURE_WIDTH = 760;
const MAX_PICTURE_HEIGHT = 540;
const PNG_BYTE_THRESHOLD = 84 * 1024;
const SINGLE_PICTURE_BASE64_LIMIT = 140 * 1024;
const FRESHNESS_SKEW_MS = 3_500;
const REFRESH_COOLDOWN_MS = 15_000;
const CHROME_UNAVAILABLE_BACKOFF_MS = 5 * 60_000;
const FIRST_POLL_RENDER_BUDGET_MS = 4_000;

export type WidgetHostService = {
  core?: Pick<CoreStore, 'getNote'> & Partial<Pick<CoreStore, 'getLayout' | 'readRecord' | 'queryRecords'>>;
  resources?: Pick<ResourceRegistry, 'read'>;
  workspaceRoot?: string;
  dataRoot?: string;
  requireEngine?: () => import('../application/contracts').CodeEngine;
  dispatch?(method: string, input: Record<string, unknown>, caller?: { kind: 'user' }, signal?: AbortSignal): Promise<unknown>;
};

export interface WidgetRenderHost {
  viewOrigin?: () => string | undefined;
  themes?: () => ThemeCatalog | undefined;
  launchBrowser?: LaunchBrowser;
}

const iconCache = new Map<string, OwnerWidgetIcon | null>();
const encodedPictureCache = new Map<string, { mime: 'image/png' | 'image/webp'; imageBase64: string; width: number; height: number }>();
const refreshLanes = new SerialLanes<string>();
const inFlightRefreshes = new Map<string, Promise<void>>();
const refreshAttempts = new Map<string, { at: number; targetUpdatedAt: number }>();
let chromeUnavailableUntil = 0;

function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

function cleanLine(value: string, maxLength: number): string {
  return Array.from(value.replace(/\0/g, '').replace(/\s+/g, ' ').trim()).slice(0, maxLength).join('');
}

function stripMarkdownInline(value: string): string {
  return value
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/(\*\*|__)(.*?)\1/g, '$2')
    .replace(/(\*|_)(.*?)\1/g, '$2')
    .replace(/~~(.*?)~~/g, '$1')
    .trim();
}

export async function rasterizeWidgetNoteIcon(icon: NoteIcon | null | undefined): Promise<OwnerWidgetIcon | undefined> {
  if (!icon || typeof icon !== 'object') return undefined;
  if (icon.type === 'emoji' && typeof icon.value === 'string') {
    const trimmed = cleanLine(icon.value, 16);
    return trimmed ? { type: 'emoji', value: trimmed } : undefined;
  }
  if (icon.type !== 'svg' || typeof icon.src !== 'string' || !icon.src.startsWith('data:image/svg+xml;base64,')) {
    return undefined;
  }
  const cacheKey = `${icon.monochrome === true ? '1' : '0'}:${sha256(icon.src)}`;
  if (iconCache.has(cacheKey)) return iconCache.get(cacheKey) ?? undefined;
  const rawBase64 = icon.src.slice('data:image/svg+xml;base64,'.length);
  if (!rawBase64 || rawBase64.length > 96 * 1024) return undefined;
  try {
    const svgBuffer = Buffer.from(rawBase64, 'base64');
    if (!svgBuffer.length || svgBuffer.length > 64 * 1024) return undefined;
    const png = await sharp(svgBuffer, { density: 288 })
      .resize(72, 72, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
      .png({ compressionLevel: 9 })
      .toBuffer();
    const resolved: OwnerWidgetIcon = {
      type: 'png',
      base64: png.toString('base64'),
      ...(icon.monochrome === true ? { monochrome: true } : {}),
    };
    if (iconCache.size >= 256) iconCache.delete(iconCache.keys().next().value!);
    iconCache.set(cacheKey, resolved);
    return resolved;
  } catch {
    if (iconCache.size >= 256) iconCache.delete(iconCache.keys().next().value!);
    iconCache.set(cacheKey, null);
    return undefined;
  }
}

function statusBadgeLabel(rawStatus: unknown, done: boolean): string | undefined {
  if (done || typeof rawStatus !== 'string') return undefined;
  const normalized = rawStatus.trim();
  if (!normalized || normalized === 'pending' || normalized === 'todo' || normalized === 'open' || normalized === 'idle') return undefined;
  const mapped: Record<string, string> = {
    blocking: '阻塞',
    blocked: '阻塞',
    running: '进行中',
    in_progress: '进行中',
    'in-progress': '进行中',
    doing: '进行中',
    failed: '失败',
    error: '异常',
    paused: '已暂停',
    waiting: '待确认',
    'needs-input': '待确认',
  };
  return cleanLine(mapped[normalized] ?? normalized, 20) || undefined;
}

async function readDocumentVersionAndItems(
  core: Pick<CoreStore, 'readRecord' | 'queryRecords'>,
  noteId: string,
): Promise<{ updatedAt: number; items: OwnerWidgetNoteItem[] }> {
  const manifest = await core.readRecord<{ dataVersion?: string; generation?: string; collections?: Record<string, unknown> }>(
    'note_db',
    `${noteId}/$documents/model`,
  ).catch(() => undefined);
  const collections = manifest?.value?.collections ? Object.keys(manifest.value.collections) : [];
  const generation = manifest?.value?.generation ?? manifest?.value?.dataVersion;
  if (!manifest || !generation || !collections.length) {
    return { updatedAt: manifest?.updatedAt ?? 0, items: [] };
  }
  let updatedAt = manifest.updatedAt ?? 0;
  const activeItems: OwnerWidgetNoteItem[] = [];
  const completedItems: OwnerWidgetNoteItem[] = [];

  for (const collection of collections.slice(0, 4)) {
    const genRow = await core.readRecord('note_db', `${noteId}/$documents/${textKey(generation)}/${textKey(collection)}/g`).catch(() => undefined);
    if (genRow?.updatedAt) updatedAt = Math.max(updatedAt, genRow.updatedAt);
    if (activeItems.length >= MAX_WIDGET_ITEMS) continue;
    const prefix = `${noteId}/$documents/${textKey(generation)}/${textKey(collection)}/r/`;
    const page = await core.queryRecords<{ value?: Record<string, unknown> }>('note_db', { prefix, limit: 24 }).catch(() => undefined);
    for (const row of page?.rows ?? []) {
      if (row.updatedAt) updatedAt = Math.max(updatedAt, row.updatedAt);
      const doc = row.value?.value;
      if (!doc || typeof doc !== 'object' || doc.archived === true) continue;
      const rawTitle = [doc.title, doc.name, doc.summary, doc.label, doc.text, doc.subject, doc.question, doc.heading, doc.fileName]
        .find((candidate): candidate is string => typeof candidate === 'string' && candidate.trim().length > 0);
      if (!rawTitle) continue;
      const title = cleanLine(stripMarkdownInline(rawTitle), 96);
      if (!title) continue;
      const done = doc.done === true || doc.completed === true || doc.status === 'done' || doc.status === 'completed';
      const rawSub = [doc.conclusion, doc.progress, doc.description, doc.detail, doc.subtitle]
        .find((candidate): candidate is string => typeof candidate === 'string' && candidate.trim().length > 0);
      const subtitleCandidate = rawSub ? cleanLine(stripMarkdownInline(rawSub), 72) : undefined;
      const subtitle = subtitleCandidate && subtitleCandidate !== title ? subtitleCandidate : undefined;
      const badge = statusBadgeLabel(doc.status, done);
      const item: OwnerWidgetNoteItem = {
        title,
        ...(subtitle ? { subtitle } : {}),
        ...(done ? { done: true } : {}),
        ...(badge ? { badge } : {}),
      };
      if (done) {
        if (completedItems.length < MAX_WIDGET_ITEMS) completedItems.push(item);
      } else if (activeItems.length < MAX_WIDGET_ITEMS) {
        activeItems.push(item);
      }
    }
  }
  const merged = [...activeItems, ...completedItems].slice(0, MAX_WIDGET_ITEMS);
  return { updatedAt, items: merged };
}

function parseBodyContent(raw: string): { items: OwnerWidgetNoteItem[]; body?: string } {
  const lines = raw.replace(/\r\n/g, '\n').split('\n');
  const items: OwnerWidgetNoteItem[] = [];
  const paragraphs: string[] = [];
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || /^```/.test(trimmed) || /^---+$/.test(trimmed)) continue;
    const taskMatch = /^(?:[-*+]|\d+\.)\s+\[([ xX])\]\s+(.+)$/.exec(trimmed);
    if (taskMatch) {
      const title = cleanLine(stripMarkdownInline(taskMatch[2]!), 96);
      if (title && items.length < MAX_WIDGET_ITEMS) {
        items.push({ title, ...(taskMatch[1]!.toLowerCase() === 'x' ? { done: true } : {}) });
      }
      continue;
    }
    const bulletMatch = /^(?:[-*+]|\d+\.)\s+(.+)$/.exec(trimmed);
    if (bulletMatch) {
      const title = cleanLine(stripMarkdownInline(bulletMatch[1]!), 96);
      if (title && items.length < MAX_WIDGET_ITEMS) items.push({ title });
      continue;
    }
    const headingStripped = trimmed.replace(/^#{1,6}\s+/, '');
    const cleaned = cleanLine(stripMarkdownInline(headingStripped), 160);
    if (cleaned && paragraphs.length < 4) paragraphs.push(cleaned);
  }
  const body = paragraphs.length ? cleanLine(paragraphs.join(' · '), 280) : undefined;
  return { items, ...(body ? { body } : {}) };
}

async function readStateProjection(
  core: Partial<Pick<CoreStore, 'readRecord'>>,
  note: NoteRecord,
): Promise<{ updatedAt: number; summary?: string; body?: string; items: OwnerWidgetNoteItem[] }> {
  if (!core.readRecord || hasStoredModelContract(note)) return { updatedAt: 0, items: [] };
  const record = await core.readRecord<JsonValue>('states', note.stateRef).catch(() => undefined);
  if (!record) return { updatedAt: 0, items: [] };
  const updatedAt = record.updatedAt ?? 0;
  const val = record.value;
  if (typeof val === 'string') {
    const parsed = parseBodyContent(val);
    return { updatedAt, ...parsed };
  }
  if (!val || typeof val !== 'object' || Array.isArray(val)) return { updatedAt, items: [] };
  const obj = val as Record<string, JsonValue | undefined>;
  const rawSummary = typeof obj.summary === 'string' ? cleanLine(stripMarkdownInline(obj.summary), 140) : undefined;
  const textCandidate = [obj.body, obj.markdown, obj.text, obj.content]
    .find((candidate): candidate is string => typeof candidate === 'string' && candidate.trim().length > 0);
  if (textCandidate) {
    const parsed = parseBodyContent(textCandidate);
    return { updatedAt, ...(rawSummary ? { summary: rawSummary } : {}), ...parsed };
  }
  const arrayCandidate = [obj.items, obj.todos, obj.tasks, obj.rows, obj.entries]
    .find((candidate): candidate is JsonValue[] => Array.isArray(candidate) && candidate.length > 0);
  const items: OwnerWidgetNoteItem[] = [];
  if (arrayCandidate) {
    for (const entry of arrayCandidate) {
      if (items.length >= MAX_WIDGET_ITEMS) break;
      if (typeof entry === 'string') {
        const title = cleanLine(stripMarkdownInline(entry), 96);
        if (title) items.push({ title });
      } else if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
        const rec = entry as Record<string, unknown>;
        const rawTitle = [rec.title, rec.name, rec.label, rec.text, rec.summary]
          .find((candidate): candidate is string => typeof candidate === 'string' && candidate.trim().length > 0);
        if (!rawTitle) continue;
        const done = rec.done === true || rec.completed === true || rec.status === 'done';
        items.push({ title: cleanLine(stripMarkdownInline(rawTitle), 96), ...(done ? { done: true } : {}) });
      }
    }
  }
  return { updatedAt, ...(rawSummary ? { summary: rawSummary } : {}), items };
}

async function encodeWidgetPicture(
  bytes: Buffer,
  metadata: NotePictureMetadata,
  imageHash: string,
  fresh: boolean,
): Promise<{ picture: OwnerWidgetPicture; imageHash: string } | undefined> {
  const cached = encodedPictureCache.get(imageHash);
  if (cached) {
    return {
      imageHash,
      picture: {
        ...cached,
        bare: metadata.bare,
        capturedAt: metadata.capturedAt,
        fresh,
      },
    };
  }
  try {
    const pipeline = sharp(bytes).resize(MAX_PICTURE_WIDTH, MAX_PICTURE_HEIGHT, {
      fit: 'inside',
      withoutEnlargement: true,
    });
    const pngInfo = await pipeline.clone().png({ compressionLevel: 8 }).toBuffer({ resolveWithObject: true });
    let mime: 'image/png' | 'image/webp' = 'image/png';
    let encodedBuffer = pngInfo.data;
    let width = pngInfo.info.width || metadata.width;
    let height = pngInfo.info.height || metadata.height;
    if (encodedBuffer.length > PNG_BYTE_THRESHOLD) {
      const webpInfo = await pipeline.clone().webp({ quality: 84 }).toBuffer({ resolveWithObject: true });
      if (webpInfo.data.length < encodedBuffer.length) {
        mime = 'image/webp';
        encodedBuffer = webpInfo.data;
        width = webpInfo.info.width || width;
        height = webpInfo.info.height || height;
      }
    }
    const imageBase64 = encodedBuffer.toString('base64');
    if (imageBase64.length > SINGLE_PICTURE_BASE64_LIMIT) return undefined;
    const entry = { mime, imageBase64, width, height };
    if (encodedPictureCache.size >= 128) encodedPictureCache.delete(encodedPictureCache.keys().next().value!);
    encodedPictureCache.set(imageHash, entry);
    return {
      imageHash,
      picture: {
        ...entry,
        bare: metadata.bare,
        capturedAt: metadata.capturedAt,
        fresh,
      },
    };
  } catch {
    const imageBase64 = bytes.toString('base64');
    if (imageBase64.length > SINGLE_PICTURE_BASE64_LIMIT) return undefined;
    return {
      imageHash,
      picture: {
        mime: 'image/png',
        imageBase64,
        width: metadata.width,
        height: metadata.height,
        bare: metadata.bare,
        capturedAt: metadata.capturedAt,
        fresh,
      },
    };
  }
}

async function readStoredWidgetPicture(
  dataRoot: string,
  noteId: string,
  scheme: 'light' | 'dark',
  dataUpdatedAt: number,
  family: 'medium' | 'small' = 'medium',
): Promise<{ picture: OwnerWidgetPicture; imageHash: string; widgetAdapted: boolean } | undefined> {
  const widgetKey = `${scheme}:widget-${family}`;
  let raw = await readNotePicture(dataRoot, noteId, widgetKey).catch(() => undefined);
  let widgetAdapted = Boolean(raw);
  if (!raw && family === 'medium') {
    raw = await readNotePicture(dataRoot, noteId, `${scheme}:mobile`)
      .catch(() => readNotePicture(dataRoot, noteId, scheme))
      .catch(() => undefined);
  }
  if (!raw) return undefined;
  const fresh = raw.metadata.capturedAt >= dataUpdatedAt - FRESHNESS_SKEW_MS;
  const encoded = await encodeWidgetPicture(raw.bytes, raw.metadata, raw.imageHash, fresh);
  return encoded ? { ...encoded, widgetAdapted } : undefined;
}

function maybeScheduleWidgetPictureRefresh(
  service: WidgetHostService,
  renderHost: WidgetRenderHost | undefined,
  noteId: string,
  dataUpdatedAt: number,
): Promise<void> | undefined {
  const dataRoot = service.dataRoot;
  const core = service.core;
  const resources = service.resources;
  if (!dataRoot || !core?.getNote || !core.getLayout || !resources || !renderHost?.viewOrigin || !renderHost.themes) return undefined;
  const now = Date.now();
  if (now < chromeUnavailableUntil) return undefined;
  if (!renderHost.viewOrigin() || !renderHost.themes()?.themes.length) return undefined;

  const existing = inFlightRefreshes.get(noteId);
  if (existing) return existing;

  const prior = refreshAttempts.get(noteId);
  if (prior && prior.targetUpdatedAt >= dataUpdatedAt && now - prior.at < REFRESH_COOLDOWN_MS) return undefined;
  refreshAttempts.set(noteId, { at: now, targetUpdatedAt: dataUpdatedAt });
  if (refreshAttempts.size > 256) refreshAttempts.delete(refreshAttempts.keys().next().value!);

  const task = refreshLanes.run('widget-compact-render', async () => {
    try {
      const captured = await captureLiveCompactPictures(
        {
          core: { getNote: core.getNote.bind(core), getLayout: core.getLayout!.bind(core) },
          dataRoot,
          resources: resources as ResourceRegistry,
          workspaceRoot: service.workspaceRoot ?? dataRoot,
          requireEngine: service.requireEngine,
        },
        {
          viewOrigin: renderHost.viewOrigin!,
          themes: renderHost.themes!,
          launch: renderHost.launchBrowser,
          timeoutMs: 12_000,
        },
        noteId,
      );
      if (!captured) return;
      const exists = async () => {
        const row = await core.getNote(noteId);
        return Boolean(row && !row.value.archived);
      };
      const saves: Array<[string, typeof captured.light]> = [
        ['light:widget-medium', captured.light],
        ['dark:widget-medium', captured.dark],
        ['light:widget-small', captured.smallLight],
        ['dark:widget-small', captured.smallDark],
      ];
      await Promise.all(
        saves.map(([key, item]) =>
          item
            ? saveNotePicture(
                dataRoot,
                noteId,
                key,
                { width: item.width, height: item.height, hot: [], bare: false, capturedAt: item.capturedAt },
                item.bytes,
                exists,
              ).catch(() => {})
            : Promise.resolve(),
        ),
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/No installed Chromium|Executable doesn't exist|not found|ENOENT/i.test(message)) {
        chromeUnavailableUntil = Date.now() + CHROME_UNAVAILABLE_BACKOFF_MS;
      }
    }
  }).finally(() => {
    inFlightRefreshes.delete(noteId);
  });

  inFlightRefreshes.set(noteId, task);
  return task;
}

async function readResource<T>(
  resources: Pick<ResourceRegistry, 'read'>,
  workspace: string,
  name: string,
  input: ResourceValue,
  signal: AbortSignal,
): Promise<T | undefined> {
  try {
    const res = await resources.read({ name, input }, { workspace, access: 'user' }, signal);
    return !res.error ? (res.data as unknown as T) : undefined;
  } catch {
    return undefined;
  }
}

export function ownerWidgetPorts(
  service: WidgetHostService,
  renderHost?: WidgetRenderHost,
): {
  notes?: (signal: AbortSignal) => Promise<readonly OwnerWidgetNoteEntry[]>;
  noteWidget?: (input: NoteWidgetInput, signal: AbortSignal) => Promise<Omit<OwnerNoteWidgetSnapshot, 'desktopProtocolVersion' | 'instanceId'>>;
} {
  const core = service.core;
  const resources = service.resources;
  if (!core?.getNote || !resources) return {};
  const workspace = () => service.workspaceRoot ?? service.dataRoot ?? '';

  return {
    async notes(signal) {
      const directory = await readResource<DesktopRecord[]>(resources, workspace(), 'desktop.list', {}, signal);
      signal.throwIfAborted();
      if (!Array.isArray(directory)) return [];
      const activeDesktops = directory.filter(desktop => desktop && typeof desktop.id === 'string' && !desktop.archived);
      const perDesktop = await Promise.all(activeDesktops.map(async desktop => {
        const input = { desktopId: desktop.id };
        const [notes, layouts, activityRows] = await Promise.all([
          readResource<NoteSummary[]>(resources, workspace(), 'desktop.notes', input, signal),
          readResource<Array<{ id: string; x: number; y: number }>>(resources, workspace(), 'desktop.layouts', input, signal),
          readResource<Array<{ id: string; activity?: string }>>(resources, workspace(), 'desktop.activity', input, signal),
        ]);
        if (!Array.isArray(notes)) return [];
        const visible = notes.filter(note => !note.archived && !note.canvasHidden);
        const positions = new Map((layouts ?? []).map(layout => [layout.id, layout]));
        const activities = new Map((activityRows ?? []).map(row => [row.id, row.activity]));
        const order = mobileNoteOrder(
          mobileNoteReadingOrder(visible.map(note => positions.get(note.id) ?? note)),
          desktop.mobileNoteOrder,
        );
        const notesById = new Map(visible.map(note => [note.id, note]));
        const ordered = order.map(id => notesById.get(id)).filter((note): note is NoteSummary => Boolean(note));
        return Promise.all(ordered.map(async (note): Promise<OwnerWidgetNoteEntry> => {
          const icon = await rasterizeWidgetNoteIcon(note.icon);
          const subtitleRaw = note.summary ?? note.purpose;
          const subtitle = subtitleRaw ? cleanLine(stripMarkdownInline(subtitleRaw), 120) : undefined;
          const parsedUpdated = note.updatedAt ? Date.parse(note.updatedAt) : NaN;
          const activity = activities.get(note.id) ?? note.activity;
          return {
            id: note.id,
            desktopId: desktop.id,
            desktopName: desktop.name,
            title: cleanLine(note.title || '未命名便笺', 240) || '未命名便笺',
            ...(subtitle ? { subtitle } : {}),
            ...(icon ? { icon } : {}),
            ...(note.paletteId ? { paletteId: note.paletteId } : {}),
            ...(note.color ? { color: note.color } : {}),
            ...(note.kind ? { kind: note.kind } : {}),
            ...(activity ? { activity } : {}),
            ...(Number.isFinite(parsedUpdated) ? { updatedAt: parsedUpdated } : {}),
          };
        }));
      }));
      signal.throwIfAborted();
      return perDesktop.flat().slice(0, MAX_CATALOG_NOTES);
    },

    async noteWidget(input, signal) {
      const noteSnapshot = await core.getNote(input.noteId);
      signal.throwIfAborted();
      if (!noteSnapshot || noteSnapshot.value.archived || noteSnapshot.value.canvasHidden) {
        return { desktopId: input.desktopId, noteId: input.noteId, status: 'unavailable' };
      }
      const noteRecord = noteSnapshot.value;
      const directory = await readResource<DesktopRecord[]>(resources, workspace(), 'desktop.list', {}, signal);
      signal.throwIfAborted();
      const effectiveDesktopId = noteRecord.desktopId || input.desktopId;
      const desktop = Array.isArray(directory)
        ? directory.find(item => item.id === effectiveDesktopId && !item.archived)
        : undefined;
      if (Array.isArray(directory) && !desktop) {
        return { desktopId: effectiveDesktopId, noteId: input.noteId, status: 'unavailable' };
      }

      const desktopInput = { desktopId: effectiveDesktopId };
      const [desktopNotes, activityRows, docData, stateData, icon] = await Promise.all([
        readResource<NoteSummary[]>(resources, workspace(), 'desktop.notes', desktopInput, signal),
        readResource<Array<{ id: string; activity?: string }>>(resources, workspace(), 'desktop.activity', desktopInput, signal),
        core.readRecord && core.queryRecords
          ? readDocumentVersionAndItems({ readRecord: core.readRecord.bind(core), queryRecords: core.queryRecords.bind(core) }, input.noteId)
          : Promise.resolve({ updatedAt: 0, items: [] as OwnerWidgetNoteItem[] }),
        readStateProjection(core, noteRecord),
        rasterizeWidgetNoteIcon(noteRecord.icon),
      ]);
      signal.throwIfAborted();

      const summaryRow = Array.isArray(desktopNotes) ? desktopNotes.find(item => item.id === input.noteId) : undefined;
      const activity = (Array.isArray(activityRows) ? activityRows.find(item => item.id === input.noteId)?.activity : undefined)
        ?? summaryRow?.activity
        ?? (noteRecord.followingPaused ? 'paused' : 'idle');
      const kind: 'content' | 'view' | 'code' = summaryRow?.kind ?? (noteRecord.viewEntry ? 'view' : noteRecord.codeVersion ? 'code' : 'content');
      const dataUpdatedAt = Math.max(noteRecord.updatedAt ?? 0, docData.updatedAt, stateData.updatedAt);

      let [lightPic, darkPic, smallLightPic, smallDarkPic] = service.dataRoot
        ? await Promise.all([
            readStoredWidgetPicture(service.dataRoot, input.noteId, 'light', dataUpdatedAt, 'medium'),
            readStoredWidgetPicture(service.dataRoot, input.noteId, 'dark', dataUpdatedAt, 'medium'),
            readStoredWidgetPicture(service.dataRoot, input.noteId, 'light', dataUpdatedAt, 'small'),
            readStoredWidgetPicture(service.dataRoot, input.noteId, 'dark', dataUpdatedAt, 'small'),
          ])
        : [undefined, undefined, undefined, undefined];

      const isWidgetReady = (entry: typeof lightPic) => Boolean(entry?.widgetAdapted && entry.picture.fresh);
      const needsPictureRefresh = kind === 'view' && Boolean(noteRecord.codeVersion && noteRecord.viewEntry)
        && (!isWidgetReady(lightPic) || !isWidgetReady(darkPic) || !isWidgetReady(smallLightPic) || !isWidgetReady(smallDarkPic));
      if (needsPictureRefresh && service.dataRoot) {
        const refreshPromise = maybeScheduleWidgetPictureRefresh(service, renderHost, input.noteId, dataUpdatedAt);
        if (refreshPromise) {
          await Promise.race([
            refreshPromise,
            new Promise<void>(resolve => setTimeout(resolve, FIRST_POLL_RENDER_BUDGET_MS)),
          ]);
          if (!signal.aborted) {
            [lightPic, darkPic, smallLightPic, smallDarkPic] = await Promise.all([
              readStoredWidgetPicture(service.dataRoot, input.noteId, 'light', dataUpdatedAt, 'medium'),
              readStoredWidgetPicture(service.dataRoot, input.noteId, 'dark', dataUpdatedAt, 'medium'),
              readStoredWidgetPicture(service.dataRoot, input.noteId, 'light', dataUpdatedAt, 'small'),
              readStoredWidgetPicture(service.dataRoot, input.noteId, 'dark', dataUpdatedAt, 'small'),
            ]);
          }
        }
      }
      signal.throwIfAborted();

      const summaryBodyParsed = !docData.items.length && !stateData.items.length && typeof summaryRow?.body === 'string'
        ? parseBodyContent(summaryRow.body)
        : undefined;
      const items = docData.items.length > 0
        ? docData.items
        : stateData.items.length > 0
          ? stateData.items
          : summaryBodyParsed?.items ?? [];

      const title = cleanLine(summaryRow?.title || noteRecord.name || '未命名便笺', 240) || '未命名便笺';
      const rawSubtitle = summaryRow?.summary ?? stateData.summary ?? summaryRow?.purpose ?? noteRecord.purpose;
      const subtitleCandidate = rawSubtitle ? cleanLine(stripMarkdownInline(rawSubtitle), 140) : undefined;
      const subtitle = subtitleCandidate && subtitleCandidate !== title ? subtitleCandidate : undefined;
      const bodyCandidate = stateData.body ?? summaryBodyParsed?.body;
      const body = bodyCandidate && bodyCandidate !== subtitle && bodyCandidate !== title ? bodyCandidate : undefined;

      const revision = sha256(JSON.stringify({
        v: OWNER_DESKTOP_PROTOCOL_VERSION,
        desktopId: effectiveDesktopId,
        desktopName: desktop?.name ?? '',
        title,
        subtitle: subtitle ?? '',
        body: body ?? '',
        icon: icon ? (icon.type === 'emoji' ? `e:${icon.value}` : `p:${icon.monochrome ? 1 : 0}:${sha256(icon.base64)}`) : '',
        paletteId: noteRecord.paletteId ?? '',
        color: noteRecord.color ?? '',
        kind,
        activity,
        updatedAt: dataUpdatedAt,
        items,
        light: lightPic ? `${lightPic.imageHash}:${lightPic.picture.fresh ? 1 : 0}:${lightPic.widgetAdapted ? 1 : 0}` : '',
        dark: darkPic ? `${darkPic.imageHash}:${darkPic.picture.fresh ? 1 : 0}:${darkPic.widgetAdapted ? 1 : 0}` : '',
        smallLight: smallLightPic ? `${smallLightPic.imageHash}:${smallLightPic.picture.fresh ? 1 : 0}` : '',
        smallDark: smallDarkPic ? `${smallDarkPic.imageHash}:${smallDarkPic.picture.fresh ? 1 : 0}` : '',
      }));

      if (input.knownRevision && input.knownRevision === revision) {
        return {
          desktopId: effectiveDesktopId,
          ...(desktop?.name ? { desktopName: desktop.name } : {}),
          noteId: input.noteId,
          status: 'ok',
          revision,
          unchanged: true,
        };
      }

      const pictures = lightPic || darkPic || smallLightPic || smallDarkPic
        ? {
            ...(lightPic ? { light: lightPic.picture } : {}),
            ...(darkPic ? { dark: darkPic.picture } : {}),
            ...(smallLightPic ? { smallLight: smallLightPic.picture } : {}),
            ...(smallDarkPic ? { smallDark: smallDarkPic.picture } : {}),
          }
        : undefined;

      return {
        desktopId: effectiveDesktopId,
        ...(desktop?.name ? { desktopName: desktop.name } : {}),
        noteId: input.noteId,
        status: 'ok',
        revision,
        title,
        ...(subtitle ? { subtitle } : {}),
        ...(body ? { body } : {}),
        ...(icon ? { icon } : {}),
        ...(noteRecord.paletteId ? { paletteId: noteRecord.paletteId } : {}),
        ...(noteRecord.color ? { color: noteRecord.color } : {}),
        kind,
        activity,
        updatedAt: dataUpdatedAt,
        ...(items.length ? { items } : {}),
        ...(pictures ? { pictures } : {}),
      };
    },
  };
}

import { IFRAME_BRIDGE_VERSION } from '@dsh-workbench/runtime/internal';
import { ui } from '../../ui-copy';
import { frontendFingerprint } from '../../frontend-recovery';
import type { CardPicture } from '../../../card-picture-contract';
import type { CameraStore } from '../../camera-store';
import { decodeSnapshotBlobBitmap, type NoteSnapshot } from '../../note-snapshots';
import type { CanvasDesktopHost } from './host';
import type { FromPresenter } from './protocol';

/** Only the frame that produced this picture may handle its click. */
export function clickCardRegion(frame: HTMLIFrameElement, hit: Extract<FromPresenter, { kind: 'card-click' }>) {
  const token = new URL(frame.src).searchParams.get('frontendGeneration');
  if (!token || !hit.version.startsWith(token + ':') || !frame.contentWindow) return;
  frame.contentWindow.postMessage({ bridge: 'dsh-workbench-parent', version: IFRAME_BRIDGE_VERSION,
    token, kind: 'card-click', pictureVersion: hit.version, regionId: hit.regionId, controlKey: hit.controlKey, point: hit.point, whenReady: hit.whenReady }, '*');
}

type PictureFailure = 'asset' | 'capture' | 'invalid' | 'decode' | 'timeout';
export type CardStatusPriority = 'runtime' | 'setup';
type StatusClaim = { text: string; priority: CardStatusPriority };
// Setup outranks runtime; within a priority the most recently changed claim wins.
function visibleStatus(claims: Map<object, StatusClaim>) {
  let setup: string | undefined, runtime: string | undefined;
  for (const claim of claims.values()) {
    if (claim.priority === 'setup') setup = claim.text;
    else runtime = claim.text;
  }
  return setup ?? runtime;
}
const FIRST_PICTURE_MS = 10_000;
type Capture = {
  pending?: object; live: boolean; displayed?: Blob; displayedUrl?: string; version?: string;
  generation?: string; watching?: boolean; presented?: boolean; tracedGeneration?: string;
  mounts?: Set<object>; address?: string | null; epoch?: number; statuses?: Map<object, StatusClaim>;
  failures?: Set<PictureFailure>; lastFailure?: PictureFailure; timer?: ReturnType<typeof setTimeout>;
};

export type NoteStartupEvent = {
  noteId: string; at: number; attempt?: string; reason?: PictureFailure;
  phase: 'setup-wait' | 'eligible' | 'source-start' | 'source-ready' | 'source-error' | 'source-cancelled' | 'document-load' | 'compact-ready' | 'first-picture' | 'picture-error';
};

/** A decoded picture and its regions are published together. The last decode
 * to finish may belong to a previous iframe, theme, or desktop. */
export function createCardPictures(host: CanvasDesktopHost, camera: CameraStore, cancelClick?: () => void) {
  const captures = new Map<string, Capture>();
  const startup = (noteId: string, phase: NoteStartupEvent['phase'], generation?: string, reason?: PictureFailure) => {
    // The bridge generation is a capability. Only retain a grouping fingerprint.
    const event = { noteId, phase, at: Math.round(performance.now()), attempt: generation && frontendFingerprint(generation), ...(reason && { reason }) };
    const recent = host.noteStartupEvents;
    if (recent.length === 128) recent.shift();
    recent.push(event);
  };
  const listeners = new Set<() => void>();
  let moving = false;
  const publish = () => { for (const listener of listeners) listener(); };
  const scale = () => moving ? 0 : Math.min(4, (window.devicePixelRatio || 1) * Math.min(3, Math.max(1, Math.ceil(camera.getSnapshot().scale))));
  let publishedScale = scale();
  const scaleChanged = () => {
    const current = scale();
    if (publishedScale !== current) { publishedScale = current; publish(); }
  };
  const cameraChanged = camera.subscribe(scaleChanged);
  window.addEventListener('resize', scaleChanged);
  const cancelTimer = (entry: Capture) => { clearTimeout(entry.timer); entry.timer = undefined; };
  // Each compact attempt must earn its own presentation acknowledgement. Keep
  // the last readable pixels and the generation's diagnostic across attempts.
  // Replacing the entry also fences decodes that started on the old document.
  const revokeDisplayedUrl = (entry: Capture) => {
    if (entry.displayedUrl) { URL.revokeObjectURL(entry.displayedUrl); entry.displayedUrl = undefined; }
  };
  const resetAttempt = (id: string, previous: Capture) => {
    cancelTimer(previous);
    const entry: Capture = { mounts: previous.mounts, address: previous.address, epoch: previous.epoch, generation: previous.generation,
      statuses: previous.statuses, displayed: previous.displayed, displayedUrl: previous.displayedUrl, tracedGeneration: previous.tracedGeneration, live: false };
    captures.set(id, entry);
    return entry;
  };
  // Only the latest failure decides the presentation: an explicit capture or
  // decode failure after a deadline keeps the previous readable pixels.
  const showFailure = (noteId: string, entry: Capture, awaitingVersion?: string) =>
    host.post({ kind: 'card-inactive', noteId, fallback: ui('预览暂时不可用，打开便笺查看详情。'), timedOut: entry.lastFailure === 'timeout', awaitingVersion });
  const failed = (noteId: string, reason: PictureFailure) => {
    const entry = captures.get(noteId);
    if (!entry?.generation || !entry.watching) return;
    cancelTimer(entry);
    // A slow paint acknowledgement can arrive after the deadline. Keep the
    // matching uploaded texture and any decode that could still replace it.
    const awaitingVersion = reason === 'timeout' ? entry.version : undefined;
    if (reason !== 'timeout' || !entry.live) {
      entry.live = false; entry.pending = undefined; entry.version = undefined;
    }
    const failures = entry.failures ??= new Set();
    entry.lastFailure = reason;
    if (!failures.has(reason)) {
      failures.add(reason);
      startup(noteId, 'picture-error', entry.generation, reason);
    }
    showFailure(noteId, entry, awaitingVersion);
  };
  const detailOwners = new Set<object>();
  const schedule = (noteId: string, entry: Capture) => {
    if (detailOwners.size || document.hidden || !entry.watching || entry.statuses?.size || entry.presented || entry.failures) {
      cancelTimer(entry);
    } else if (entry.timer === undefined) {
      entry.timer = setTimeout(() => failed(noteId, 'timeout'), FIRST_PICTURE_MS);
    }
  };
  const scheduleAll = () => { for (const [id, entry] of captures) schedule(id, entry); };
  document.addEventListener('visibilitychange', scheduleAll);
  const listen = host.onMessage(message => {
    if (message.kind === 'card-presented') {
      const entry = captures.get(message.noteId), generation = message.version.split(':')[0]!;
      if (entry?.live && entry.version === message.version && entry.generation === generation) {
        cancelTimer(entry);
        entry.failures = undefined; entry.lastFailure = undefined;
        entry.presented = true;
        if (entry.tracedGeneration !== generation) {
          entry.tracedGeneration = generation;
          startup(message.noteId, 'first-picture', generation);
        }
      }
    }
    if (message.kind === 'card-presented' && message.duration !== undefined && Number.isFinite(message.duration)
      && message.duration >= 0 && captures.get(message.noteId)?.live && !document.hidden && navigator.onLine) {
      const timings = host.cardPictureTimings;
      if (timings.length === 100) timings.shift();
      timings.push({ noteId: message.noteId, version: message.version, duration: message.duration });
    }
    if (message.kind === 'interactive') { moving = !message.interactive; scaleChanged(); }
  });
  const update = async (id: string, image: Blob, width: number, height: number, bare: boolean | undefined, live?: CardPicture) => {
    const entry: Capture = captures.get(id) ?? { live: false };
    if (live) {
      const generation = live.version.split(':')[0]!;
      // A capture begun under the previous snapshot address (e.g. old theme)
      // must neither be shown nor cached under the new one.
      if ((entry.generation && entry.generation !== generation) || (live.epoch ?? 0) !== (entry.epoch ?? 0)) return false;
      entry.generation = generation;
    } else if (entry.live || entry.displayed === image) return false;
    const ticket = {};
    entry.pending = ticket; entry.live = Boolean(live); captures.set(id, entry);
    try {
      const bitmap = await decodeSnapshotBlobBitmap(image);
      if (host.disposed || captures.get(id) !== entry || entry.pending !== ticket) { bitmap.close(); return false; }
      host.post({ kind: 'card-picture', usageContent: live?.usageContent === true, noteId: id, bitmap, width, height, bare, version: live?.version, regions: live?.regions, changedAt: live?.changedAt }, [bitmap]);
      if (entry.displayed !== image) revokeDisplayedUrl(entry);
      entry.displayed = image; entry.version = live?.version;
      return true;
    } catch {
      if (!host.disposed && captures.get(id) === entry && entry.pending === ticket) {
        entry.live = false;
        if (live) failed(id, 'decode');
      }
      return false;
    }
  };
  host.onDispose(() => {
    for (const entry of captures.values()) { cancelTimer(entry); revokeDisplayedUrl(entry); }
    document.removeEventListener('visibilitychange', scheduleAll);
    listen(); cameraChanged(); window.removeEventListener('resize', scaleChanged);
    host.cardPictureTimings.length = 0; host.noteStartupEvents.length = 0; captures.clear(); listeners.clear();
  });
  return {
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    startup, scale, failed,
    cardUrl(noteId: string) {
      const entry = captures.get(noteId);
      if (!entry?.displayed) return undefined;
      return entry.displayedUrl ??= URL.createObjectURL(entry.displayed);
    },
    detail(owner: object, open: boolean) {
      if (open) {
        if (cancelClick) cancelClick();
        else host.post({ kind: 'card-click-cancel' });
      }
      const wasCovered = detailOwners.size > 0;
      if (open) detailOwners.add(owner); else detailOwners.delete(owner);
      if (wasCovered !== (detailOwners.size > 0)) scheduleAll();
    },
    // Returns the snapshot-address epoch the request must carry. The guest
    // recaptures whenever it changes and echoes it on each picture.
    expect(noteId: string, generation: string | undefined) {
      let entry = captures.get(noteId);
      if (!entry) {
        if (!generation) return 0;
        entry = { live: false }; captures.set(noteId, entry);
      }
      if (generation && entry.generation && entry.generation !== generation) {
        entry = resetAttempt(noteId, entry);
        host.post({ kind: 'card-inactive', noteId });
      }
      if (generation) entry.generation = generation;
      entry.watching = Boolean(generation);
      schedule(noteId, entry);
      return entry.epoch ?? 0;
    },
    setStatus(noteId: string, owner: object, status?: string, priority: CardStatusPriority = 'runtime') {
      const entry: Capture = captures.get(noteId) ?? { live: false };
      const previousClaim = entry.statuses?.get(owner);
      if (previousClaim?.text === status && (!status || previousClaim?.priority === priority)) return;
      const claims = entry.statuses ??= new Map();
      const previous = visibleStatus(claims);
      claims.delete(owner);
      if (status) claims.set(owner, { text: status, priority });
      captures.set(noteId, entry);
      const label = visibleStatus(claims);
      if (previous === label) return;
      host.post({ kind: 'card-status', noteId, status: label });
      // Status only masks the surface. The guest's outstanding capture and
      // any decode beneath the status still belong to this attempt.
      if (!label && entry.failures) showFailure(noteId, entry, entry.live ? entry.version : undefined);
      schedule(noteId, entry);
    },
    receive(id: string, picture: CardPicture | null) {
      if (picture) return update(id, picture.picture, picture.width, picture.height, picture.bare, picture);
      const entry = captures.get(id);
      if (entry) resetAttempt(id, entry);
      host.post({ kind: 'card-inactive', noteId: id });
      return Promise.resolve(false);
    },
    cached(id: string, picture: NoteSnapshot) { void update(id, picture.image, picture.width, picture.height, picture.bare); },
    mount(id: string) {
      const owner = {};
      const entry: Capture = captures.get(id) ?? { live: false };
      (entry.mounts ??= new Set()).add(owner); captures.set(id, entry);
      return () => {
        const current = captures.get(id);
        if (!current?.mounts?.delete(owner) || current.mounts.size) return;
        cancelTimer(current);
        revokeDisplayedUrl(current);
        captures.delete(id);
        if (current.statuses?.size) host.post({ kind: 'card-status', noteId: id });
        host.post({ kind: 'surface-clear', id, role: 'card' });
      };
    },
    setAddress(id: string, key: string | undefined) {
      const address = key ?? null;
      let entry: Capture = captures.get(id) ?? { live: false };
      if (entry.address === address) return;
      if (entry.address !== undefined) {
        revokeDisplayedUrl(entry);
        entry = resetAttempt(id, entry);
        entry.displayed = undefined; entry.epoch = (entry.epoch ?? 0) + 1;
        host.post({ kind: 'surface-clear', id, role: 'card' });
      }
      entry.address = address; captures.set(id, entry);
    },
  };
}
export type CanvasCardPictures = Omit<ReturnType<typeof createCardPictures>, 'cardUrl'> & { cardUrl?: (noteId: string) => string | undefined };

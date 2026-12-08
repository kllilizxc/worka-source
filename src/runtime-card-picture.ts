import { MAX_CARD_REGIONS, type CardPicture, type CardRegion } from './card-picture-contract';
import { COMMENT_IMAGE_MAX_BYTES } from './comment-image-contract';
import { DOM_SNAPSHOT_ERRORS } from './dom-snapshot-contract';
import { visibleSnapshotRect } from './dom-snapshot-geometry';
import { encodeSnapshotPng, renderDomSnapshot } from './dom-snapshot';

const controlSelector = 'button, a[href], input, select, textarea, label, summary, [role=button], [role=link], [role=checkbox], [role=switch], [role=tab], [role=menuitem], [tabindex]:not([tabindex="-1"])';
const textEntry = 'textarea, select, input:not([type=button]):not([type=submit]):not([type=checkbox]):not([type=radio]), [contenteditable]:not([contenteditable=false])';

function actionable(element: Element | null | undefined): element is HTMLElement {
  return element instanceof HTMLElement && !element.closest('[inert], [aria-hidden=true], [aria-disabled=true]')
    && !element.matches(':disabled') && !element.closest(textEntry)
    && !(element instanceof HTMLLabelElement && element.control?.matches(textEntry));
}

function cardControls(width: number, height: number, keyFor: (control: HTMLElement) => string) {
  const elements = new Map<string, HTMLElement>(), regions: CardRegion[] = [];
  const viewport = { x: 0, y: 0, width, height };
  // Children (e.g. a checkbox inside a clickable task) win first-hit tests.
  for (const element of Array.from(document.querySelectorAll<HTMLElement>(controlSelector)).reverse()) {
    if (!actionable(element)) continue;
    const box = visibleSnapshotRect(element, viewport);
    if (!box) continue;
    const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
    if (!hit || !element.contains(hit)) continue;
    const id = String(regions.length);
    elements.set(id, element);
    regions.push({ id, controlKey: keyFor(element), ...box });
    if (regions.length === MAX_CARD_REGIONS) break;
  }
  return { elements, regions };
}

const targetBytes = 0.92 * COMMENT_IMAGE_MAX_BYTES;
const minUpgrade = 1.1;

async function renderFitted(width: number, height: number, density: number, isCurrent: () => boolean, minWidth = 0) {
  let { canvas } = await renderDomSnapshot(document.documentElement, { x: 0, y: 0, width, height },
    { scale: density, card: true, isCurrent });
  let picture = await encodeSnapshotPng(canvas);
  let reduced = false;
  // Keep the same captured frame and CSS-pixel hit regions when reducing its density.
  while (picture.size > COMMENT_IMAGE_MAX_BYTES) {
    if (!isCurrent()) return;
    const ratio = Math.sqrt(targetBytes / picture.size);
    const smaller = document.createElement('canvas');
    smaller.width = Math.max(1, Math.floor(canvas.width * ratio));
    smaller.height = Math.max(1, Math.floor(canvas.height * ratio));
    if (smaller.width <= minWidth) return;
    const context = smaller.getContext('2d');
    if (!context) throw new Error(DOM_SNAPSHOT_ERRORS.failed);
    context.drawImage(canvas, 0, 0, smaller.width, smaller.height);
    canvas = smaller;
    picture = await encodeSnapshotPng(canvas);
    reduced = true;
  }
  if (canvas.width > minWidth) return { picture, width: canvas.width, reduced };
}

export function compactCardPictures(generation: string, publish: (picture: CardPicture) => void, reportFailure: () => void) {
  const controlKeys = new WeakMap<HTMLElement, string>();
  let nextControl = 0;
  const keyFor = (element: HTMLElement) => {
    const key = controlKeys.get(element) ?? generation + ':' + (++nextControl);
    controlKeys.set(element, key);
    return key;
  };
  let scale = 0, epoch = 0, revision = 0, sequence = 0, capturing = false;
  let fit: { width: number; height: number; requested: number; density: number; bytes: number } | undefined;
  let timer: number | undefined, observer: MutationObserver | undefined, style: HTMLStyleElement | undefined;
  let live: { version: string; elements: Map<string, HTMLElement> } | undefined;
  let mode: 'compact' | 'expanded' = 'compact';
  let pendingClick: { control: HTMLElement; key: string; point: { x: number; y: number } } | undefined;
  let pendingTask: number | undefined;
  let pendingObserver: MutationObserver | undefined;
  const pendingEvents = ['load', 'error', 'scroll', 'transitionend', 'animationend'];
  const pendingInputEvents = ['pointerdown', 'wheel', 'keydown'];
  let changedAt: number | undefined;
  let reportedFailure = false;
  const contentChanged = () => {
    // Include coalescing, font readiness, capture and encoding in the P1 gate.
    changedAt ??= performance.timeOrigin + performance.now();
    queue();
  };
  const queue = () => {
    live = undefined;
    revision++;
    schedulePending();
    if (scale && !capturing && timer === undefined) timer = window.setTimeout(capture, 32);
  };
  const cancelClick = () => {
    pendingClick = undefined;
    clearTimeout(pendingTask);
    pendingTask = undefined;
    pendingObserver?.disconnect(); pendingObserver = undefined;
    window.removeEventListener('resize', schedulePending);
    for (const event of pendingInputEvents) window.removeEventListener(event, cancelClick, true);
    for (const event of pendingEvents) document.removeEventListener(event, schedulePending, true);
    document.fonts?.removeEventListener?.('loadingdone', schedulePending);
  };
  function clickState(control: HTMLElement, key?: string, point?: { x: number; y: number }): 'ready' | 'pending' | 'invalid' {
    if (!control.isConnected || !control.matches(controlSelector) || (key && controlKeys.get(control) !== key)) return 'invalid';
    // Capture demand and the first-data gate do not describe whether this
    // retained control can handle input. The SDK marker follows Activity's
    // effect attachment; plain DOM notes have no marker.
    const committed = document.documentElement.getAttribute('data-worka-compact-interactive');
    if (mode !== 'compact' || (committed !== null && committed !== 'true')) return 'pending';
    if (!actionable(control) || control.closest('[aria-busy=true]')) return 'pending';
    const box = visibleSnapshotRect(control, { x: 0, y: 0, width: innerWidth, height: innerHeight });
    if (!box) return 'pending';
    if (point && (point.x < box.x || point.y < box.y || point.x >= box.x + box.width || point.y >= box.y + box.height
      || document.elementFromPoint(point.x, point.y)?.closest(controlSelector) !== control)) return 'invalid';
    return 'ready';
  }
  function replayPending() {
    const pending = pendingClick;
    if (!pending) return;
    const state = clickState(pending.control, pending.key, pending.point);
    if (state === 'pending') return;
    // Clear first: the control's handler may synchronously change the view.
    // An invalid/replaced target must not replay if it reappears later.
    cancelClick();
    if (state === 'ready') pending.control.click();
  }
  function schedulePending() {
    if (!pendingClick || pendingTask !== undefined) return;
    // Compact iframes are parked offscreen; browsers can suspend their
    // animation frames even while their DOM is ready to handle input.
    pendingTask = window.setTimeout(() => {
      pendingTask = undefined;
      replayPending();
    }, 0);
  }
  async function capture() {
    timer = undefined;
    if (!scale) return;
    capturing = true;
    const started = revision, startedEpoch = epoch;
    try {
      await document.fonts.ready;
      if (started !== revision) return;
      const width = innerWidth, height = innerHeight;
      if (!width || !height) return;
      const { elements, regions } = cardControls(width, height, keyFor);
      if (fit && (fit.width !== width || fit.height !== height || fit.requested !== scale)) fit = undefined;
      const isCurrent = () => !!scale && started === revision && width === innerWidth && height === innerHeight;
      // The PNG promise may settle before the observer callback for a change made
      // in the same task. Never attach a later content flag to earlier pixels.
      const settled = () => {
        if (observer?.takeRecords().length) contentChanged();
        return isCurrent();
      };
      const send = (frame: { picture: Blob; width: number }) => {
        const usageContent = document.documentElement.hasAttribute('data-worka-compact-content');
        const version = generation + ':' + (++sequence);
        live = { version, elements };
        publish({ picture: frame.picture, width, height, scale: frame.width / width, version, regions, changedAt, usageContent, epoch: startedEpoch });
        changedAt = undefined;
        reportedFailure = false;
      };
      const frame = await renderFitted(width, height, fit?.density ?? scale, isCurrent);
      if (!frame || !settled()) return;
      send(frame);
      if (frame.reduced) {
        fit = { width, height, requested: scale, density: frame.width / width, bytes: frame.picture.size };
        return;
      }
      if (!fit || frame.picture.size > fit.bytes * 0.7) return;
      // The new content is already usable. If it has become cheaper, use its
      // byte count to try a sharper picture, up to the requested density.
      // Only re-render (and republish) for a visibly sharper picture or the
      // full requested density.
      const upgrade = Math.min(scale, frame.width / width * Math.sqrt(targetBytes / frame.picture.size));
      const minWidth = Math.min(Math.floor(frame.width * minUpgrade), Math.floor(scale * width) - 1);
      if (Math.floor(upgrade * width) <= minWidth) return;
      await new Promise(resolve => setTimeout(resolve, 32));
      if (!isCurrent()) return;
      const sharper = await renderFitted(width, height, upgrade, isCurrent, minWidth).catch(() => undefined);
      if (!settled()) return;
      if (!sharper) {
        fit.bytes = frame.picture.size;
        return;
      }
      send(sharper);
      fit = upgrade === scale && !sharper.reduced ? undefined :
        { width, height, requested: scale, density: sharper.width / width, bytes: sharper.picture.size };
    } catch (error) {
      if (started === revision) {
        changedAt = undefined;
        if (!reportedFailure) {
          const reason = Object.entries(DOM_SNAPSHOT_ERRORS).find(([, message]) => error instanceof Error && error.message === message)?.[0] ?? 'failed';
          console.warn('Worka compact picture capture failed', { reason, width: innerWidth, height: innerHeight, scale });
          reportedFailure = true;
          reportFailure();
        }
      }
      // Leave the last picture (or the note overview) on screen. A new
      // mutation, image load, resize or reconnect can produce the next one.
    } finally {
      capturing = false;
      if (started !== revision && scale) queue();
    }
  }
  const blurControl = (event: FocusEvent) => {
    if (event.target instanceof HTMLElement) event.target.blur();
  };
  const preventInput = (event: Event) => event.preventDefault();
  // A changed epoch means the host's snapshot address changed: recapture, and
  // fence any capture already running under the previous one.
  function setScale(next: number, nextEpoch = 0) {
    if (!Number.isFinite(next) || next < 0 || next > 4 || !Number.isSafeInteger(nextEpoch) || nextEpoch < 0
      || (next === scale && (nextEpoch === epoch || !next))) return;
    if (next) reportedFailure = false;
    scale = next; epoch = nextEpoch;
    if (!next) {
      changedAt = undefined;
      clearTimeout(timer); timer = undefined;
      observer?.disconnect(); observer = undefined;
      style?.remove(); style = undefined;
      window.removeEventListener('resize', queue);
      window.removeEventListener('online', queue);
      document.removeEventListener('focusin', blurControl, true);
      document.removeEventListener('beforeinput', preventInput, true);
      document.removeEventListener('load', queue, true);
      document.removeEventListener('error', queue, true);
    } else if (!observer) {
      style = document.createElement('style');
      style.textContent = '*,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent!important}html,body{overflow:clip!important}';
      document.head.appendChild(style);
      observer = new MutationObserver(contentChanged);
      observer.observe(document.body, { subtree: true, attributes: true, characterData: true, childList: true });
      observer.observe(document.documentElement, { attributes: true });
      window.addEventListener('resize', queue);
      window.addEventListener('online', queue);
      document.addEventListener('focusin', blurControl, true);
      document.addEventListener('beforeinput', preventInput, true);
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
      document.addEventListener('load', queue, true);
      document.addEventListener('error', queue, true);
    }
    queue();
  }
  function click(version: string, regionId: string, key?: string, point?: { x: number; y: number }) {
    cancelClick();
    // Recheck the live target even while the next picture is being captured.
    // An unrelated control can occupy exactly the old control's rectangle.
    let control: Element | null | undefined;
    if (key) {
      if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) return false;
      control = document.elementFromPoint(point.x, point.y)?.closest(controlSelector);
    } else if (live?.version === version) control = live.elements.get(regionId);
    if (!(control instanceof HTMLElement) || clickState(control, key, key ? point : undefined) !== 'ready') return false;
    control.click();
    return true;
  }
  return { setScale, click, cancelClick, setMode(next: 'compact' | 'expanded') {
    mode = next;
    if (next === 'expanded') cancelClick();
    else schedulePending();
  }, clickWhenReady(_version: string, _regionId: string, key?: string, point?: { x: number; y: number }) {
    cancelClick();
    if (!key || !point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) return;
    // Find the original element even while its Activity is hidden. Retaining
    // only the coordinate would confuse a temporarily hidden target with its
    // replacement, and could revive an invalid click much later.
    const control = Array.from(document.querySelectorAll<HTMLElement>(controlSelector)).find(element => controlKeys.get(element) === key);
    if (!control) return;
    pendingClick = { control, key, point };
    pendingObserver = new MutationObserver(schedulePending);
    pendingObserver.observe(document.documentElement, { subtree: true, attributes: true, childList: true, characterData: true });
    window.addEventListener('resize', schedulePending);
    // Iframe input does not bubble to the host's cancellation listeners.
    for (const event of pendingInputEvents) window.addEventListener(event, cancelClick, { capture: true, passive: true });
    for (const event of pendingEvents) document.addEventListener(event, schedulePending, true);
    document.fonts?.addEventListener?.('loadingdone', schedulePending);
    replayPending();
  } };
}

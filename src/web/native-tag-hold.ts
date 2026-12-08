import { unfoldIdentityTag } from './conversation-surface/tag-arrival';

const HOLD = 'style[data-worka-tag-hold]';
const HIDDEN = '[data-worka-identity-tag] { visibility: hidden !important; }\n[data-worka-identity-tag][data-worka-tag-released] { visibility: visible !important; }';
type TagHold = { style: HTMLStyleElement; cancel?: () => void; unfold: boolean; startedAt?: number; onReleased?: () => void; released: boolean; token?: string; root?: Element; tag?: HTMLElement; animations?: Animation[] };
const holds = new WeakMap<Document, TagHold>();

/**
 * The native page keeps showing the previous conversation's tag until the new session has opened, and shows the new one a
 * moment before it is told the tag is arriving. While the circle is in flight the host therefore hides the page's tag
 * itself, with a style the page's own rendering never touches.
 */
export function holdNativeTag(frame: HTMLIFrameElement | null) {
  try {
    const doc = frame?.contentDocument;
    if (!doc) return;
    const previous = holds.get(doc);
    previous?.cancel?.();
    previous?.animations?.forEach(animation => animation.cancel());
    doc.querySelector('[data-worka-identity-tag]')?.removeAttribute('data-worka-tag-released');
    const style = doc.querySelector<HTMLStyleElement>(HOLD) ?? doc.createElement('style');
    style.setAttribute('data-worka-tag-hold', '');
    // Several owners may hold the same binding in one commit. Replacing an
    // identical stylesheet still invalidates the whole native document.
    if (style.textContent !== HIDDEN) style.textContent = HIDDEN;
    if (!style.isConnected) (doc.head ?? doc.documentElement).append(style);
    holds.set(doc, { style, unfold: false, released: false });
  } catch { /* A native page on another origin hides its tag when its own chrome says so. */ }
}

/** Hand over once, when the tag itself (not just its container) has the current binding. */
export function releaseNativeTag(frame: HTMLIFrameElement | null, { token, unfold = false, startedAt, onReleased, presentArrival }: { token?: string; unfold?: boolean; startedAt?: number; onReleased?: () => void; presentArrival?: (tag: HTMLElement, startedAt?: number) => boolean } = {}) {
  try {
    const doc = frame?.contentDocument, hold = doc && holds.get(doc);
    if (!doc || !hold || !hold.style.isConnected) return;
    if (hold.released && token && hold.token && token !== hold.token) return;
    hold.cancel?.();
    hold.unfold ||= unfold;
    hold.startedAt ??= startedAt;
    if (onReleased) hold.onReleased = onReleased;
    const release = () => {
      const root = doc.querySelector('[data-worka-embedded]');
      if (!root) return;
      hold.root = root;
      const binding = token ?? hold.token ?? root.getAttribute('data-worka-tag-binding') ?? undefined;
      if (binding && root.getAttribute('data-worka-tag-binding') !== binding) return;
      const tag = root.querySelector<HTMLElement>('[data-worka-identity-tag]');
      const previousTag = hold.tag;
      hold.tag = tag ?? undefined;
      if (tag ? binding && tag.getAttribute('data-worka-tag-binding') !== binding : !root.hasAttribute('data-worka-bare')) return;
      // Native slot replacement can create a fresh node under the same binding.
      // It inherits the landed state, without replaying the unfold or callback.
      if (hold.released) {
        if (tag && tag !== previousTag && hold.unfold) presentArrival?.(tag, hold.startedAt);
        hold.token ??= binding; if (tag && !tag.hasAttribute('data-worka-tag-released')) tag.setAttribute('data-worka-tag-released', '');
        const notify = hold.onReleased; hold.onReleased = undefined; notify?.(); return;
      }
      hold.released = true;
      hold.token = binding;
      // A permanent rule plus one local attribute avoids invalidating every
      // native turn by replacing the document stylesheet at each landing.
      const presented = Boolean(tag && hold.unfold && presentArrival?.(tag, hold.startedAt));
      tag?.setAttribute('data-worka-tag-released', '');
      if (hold.unfold && !presented) hold.animations = unfoldIdentityTag(tag, { startedAt: hold.startedAt });
      const notify = hold.onReleased; hold.onReleased = undefined; notify?.();
    };
    const watch = new MutationObserver(records => {
      // Ignore streamed transcript mutations after landing. Observe ancestor
      // replacements too, so replacing the whole composer cannot hide its tag.
      if (hold.released && !records.some(record => record.target === hold.root || record.target === hold.tag
        || Boolean(hold.tag && record.target.contains(hold.tag))
        || Array.from(record.removedNodes).some(node => node.contains(hold.tag ?? null) || node.contains(hold.root ?? null)))) return;
      release();
    });
    watch.observe(doc, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-worka-tag-binding', 'data-worka-bare'] });
    hold.cancel = () => { watch.disconnect(); hold.cancel = undefined; };
    release();
    return hold.released;
  } catch { /* See holdNativeTag. */ }
}

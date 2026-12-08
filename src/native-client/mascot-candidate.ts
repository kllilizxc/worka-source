import { MASCOT_COMPOSER_WIDTH } from '../native-conversation-contract';

/** Measure the resident candidate, including its actual font and explicit line breaks. */
export function measureMascotCandidateWidth(composer: HTMLElement): number {
  if (!composer.closest('[data-worka-mascot]')) return 0;
  const card = composer.querySelector<HTMLElement>('[data-composer-card][data-has-candidate]');
  const candidate = card?.querySelector<HTMLElement>('[data-composer-candidate]');
  const body = candidate?.closest<HTMLElement>('[data-composer-body]');
  const identity = card?.querySelector<HTMLElement>('[data-worka-identity-tag]');
  const window = composer.ownerDocument.defaultView;
  if (!card || !candidate || !body || !identity || !window) return 0;
  const visible = window.getComputedStyle(candidate);
  if (visible.display === 'none' || visible.visibility === 'hidden') return 0;
  const style = candidate.getAttribute('style');
  let textWidth: number;
  try {
    // Restore before measuring the card: this is a synchronous intrinsic read,
    // not another text surface or a visible intermediate layout.
    candidate.style.width = 'max-content';
    candidate.style.whiteSpace = 'pre';
    textWidth = candidate.getBoundingClientRect().width;
  } finally {
    if (style === null) candidate.removeAttribute('style'); else candidate.setAttribute('style', style);
  }
  if (!textWidth) return 0;
  const inset = window.getComputedStyle(card), row = window.getComputedStyle(body);
  const pixels = (value: string) => parseFloat(value) || 0;
  const width = textWidth + identity.offsetWidth + pixels(row.columnGap)
    + pixels(inset.paddingLeft) + pixels(inset.paddingRight)
    + pixels(inset.borderLeftWidth) + pixels(inset.borderRightWidth);
  return Math.min(MASCOT_COMPOSER_WIDTH.expanded, Math.max(MASCOT_COMPOSER_WIDTH.peek, Math.ceil(width)));
}

/** Text may change without changing the current short card's measured height. */
export function observeMascotCandidate(composer: HTMLElement, measure: () => void): () => void {
  const document = composer.ownerDocument, window = document.defaultView!;
  const changed = new window.MutationObserver(measure);
  changed.observe(composer, { childList: true, characterData: true, subtree: true,
    attributes: true, attributeFilter: ['data-has-candidate', 'data-composer-candidate', 'hidden'] });
  const root = composer.closest('[data-worka-embedded]');
  if (root) changed.observe(root, { attributes: true, attributeFilter: ['data-worka-mascot'] });
  let disposed = false;
  document.fonts?.addEventListener('loadingdone', measure);
  void document.fonts?.ready.then(() => { if (!disposed) measure(); });
  return () => {
    disposed = true;
    changed.disconnect();
    document.fonts?.removeEventListener('loadingdone', measure);
  };
}

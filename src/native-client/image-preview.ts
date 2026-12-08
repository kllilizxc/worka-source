import type { PreviewImageItem } from '../shared/image-preview-navigation';

export interface NativeImagePreviewPayload {
  readonly src: string;
  readonly alt: string;
  readonly images?: readonly PreviewImageItem[];
  readonly index?: number;
}

type PreviewGroupResolver = () =>
  | { readonly images: readonly PreviewImageItem[]; readonly index: number }
  | Promise<{ readonly images: readonly PreviewImageItem[]; readonly index: number }>
  | undefined;

const previewResolvers = new WeakMap<Element, PreviewGroupResolver>();

export function bindImagePreviewGroup(element: Element, resolver: PreviewGroupResolver): () => void {
  previewResolvers.set(element, resolver);
  return () => {
    if (previewResolvers.get(element) === resolver) previewResolvers.delete(element);
  };
}

function isStandaloneImageButton(button: Element): button is HTMLButtonElement {
  if (!(button instanceof HTMLButtonElement) && button.tagName !== 'BUTTON') return false;
  if (button.closest('a[href]')) return false;
  if (button.children.length !== 1) return false;
  const img = button.querySelector<HTMLImageElement>(':scope > img');
  return Boolean(img?.getAttribute('src') || img?.src);
}

function collectContainerPreviewGroup(button: HTMLButtonElement): { images: PreviewImageItem[]; index: number } | undefined {
  const container = button.closest('[role="group"], [data-message-attachments], [class*="_gallery"]');
  if (!container) return undefined;
  const buttons = [...container.querySelectorAll('button')].filter(isStandaloneImageButton);
  if (buttons.length <= 1) return undefined;
  const items: PreviewImageItem[] = [];
  let activeIndex = 0;
  for (const candidate of buttons) {
    const img = candidate.querySelector<HTMLImageElement>(':scope > img');
    const src = img?.currentSrc || img?.src || '';
    if (!src) continue;
    if (candidate === button) activeIndex = items.length;
    items.push({ src, alt: img?.alt ?? '' });
  }
  return items.length > 1 ? { images: items, index: activeIndex } : undefined;
}

/** Markdown and message images open their preview on the host, where the backdrop
 * covers the whole window instead of this frame's centred box. Intercepting in the
 * capture phase keeps the native lightbox from opening here at all. */
export function interceptImagePreviews(
  document: Document,
  onPreview: (payload: NativeImagePreviewPayload) => void,
): () => void {
  const onClick = (event: Event) => {
    if (!(event.target instanceof Element)) return;
    const stackTrigger = event.target.closest<HTMLElement>('[data-conversation-content] [data-worka-stack-trigger]');
    if (stackTrigger) {
      const resolver = previewResolvers.get(stackTrigger);
      if (!resolver) return;
      event.preventDefault();
      event.stopPropagation();
      void Promise.resolve(resolver()).then(resolved => {
        if (!resolved || resolved.images.length === 0) return;
        const index = Math.max(0, Math.min(resolved.images.length - 1, resolved.index));
        const active = resolved.images[index]!;
        onPreview({
          src: active.src,
          alt: active.alt,
          ...(resolved.images.length > 1 ? { images: resolved.images, index } : {}),
        });
      });
      return;
    }

    // Native Markdown and attachment galleries render an image-only button.
    // Its CSS Module class is renamed by the client build, so it cannot serve as a bridge selector.
    const button = event.target.closest<HTMLButtonElement>('[data-conversation-content] button');
    if (!button || !isStandaloneImageButton(button)) return;
    const image = button.querySelector<HTMLImageElement>(':scope > img');
    const src = image?.currentSrc || image?.src;
    if (!src) return;
    event.preventDefault();
    event.stopPropagation();

    const resolverOwner = button.closest('[data-worka-dom-stack-head]') ?? button;
    const resolver = previewResolvers.get(resolverOwner) ?? previewResolvers.get(button);
    if (resolver) {
      void Promise.resolve(resolver()).then(resolved => {
        if (!resolved || resolved.images.length === 0) {
          onPreview({ src, alt: image?.alt ?? '' });
          return;
        }
        const index = Math.max(0, Math.min(resolved.images.length - 1, resolved.index));
        const active = resolved.images[index]!;
        onPreview({
          src: active.src,
          alt: active.alt,
          ...(resolved.images.length > 1 ? { images: resolved.images, index } : {}),
        });
      });
      return;
    }

    const group = collectContainerPreviewGroup(button);
    onPreview({
      src,
      alt: image?.alt ?? '',
      ...(group ? { images: group.images, index: group.index } : {}),
    });
  };
  document.addEventListener('click', onClick, true);
  return () => document.removeEventListener('click', onClick, true);
}

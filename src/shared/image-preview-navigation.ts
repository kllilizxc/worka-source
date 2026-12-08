export interface PreviewImageItem {
  readonly src: string;
  readonly alt: string;
}

export interface NormalizedPreviewImages {
  readonly images: readonly PreviewImageItem[];
  readonly index: number;
}

export function normalizePreviewImages(input: {
  readonly src?: string;
  readonly alt?: string;
  readonly images?: readonly { readonly src: string; readonly alt?: string }[];
  readonly index?: number;
}): NormalizedPreviewImages {
  const fromList = input.images?.flatMap(item =>
    typeof item?.src === 'string' && item.src.length > 0
      ? [{ src: item.src, alt: typeof item.alt === 'string' ? item.alt : '' }]
      : [],
  ) ?? [];
  const images = fromList.length > 0
    ? fromList
    : typeof input.src === 'string' && input.src.length > 0
      ? [{ src: input.src, alt: typeof input.alt === 'string' ? input.alt : '' }]
      : [];
  const rawIndex = typeof input.index === 'number' && Number.isFinite(input.index) ? Math.trunc(input.index) : 0;
  const index = images.length === 0 ? 0 : Math.max(0, Math.min(images.length - 1, rawIndex));
  return { images, index };
}

export function stepPreviewIndex(current: number, total: number, delta: -1 | 1): number {
  if (total <= 1) return 0;
  return Math.max(0, Math.min(total - 1, current + delta));
}

export interface PreviewWheelSample {
  readonly deltaX: number;
  readonly deltaY: number;
  readonly deltaMode?: number;
  readonly ctrlKey?: boolean;
  readonly timeStamp: number;
}

/**
 * Steps ±1 image per discrete wheel notch or trackpad swipe while absorbing
 * high-frequency decaying inertial momentum tails on macOS trackpads.
 */
export function createPreviewWheelStepper() {
  let acc = 0;
  let accSign: -1 | 0 | 1 = 0;
  let lockedSign: -1 | 0 | 1 = 0;
  let lastTime: number | undefined;
  let steppedAt = 0;
  let prevAbs = 0;

  return {
    reset() {
      acc = 0;
      accSign = 0;
      lockedSign = 0;
      lastTime = undefined;
      steppedAt = 0;
      prevAbs = 0;
    },
    step(sample: PreviewWheelSample): -1 | 0 | 1 {
      if (sample.ctrlKey) return 0;
      const scale = sample.deltaMode === 1 ? 16 : sample.deltaMode === 2 ? 120 : 1;
      const dx = sample.deltaX * scale;
      const dy = sample.deltaY * scale;
      const primary = Math.abs(dx) > Math.abs(dy) ? dx : dy;
      if (!Number.isFinite(primary) || primary === 0) return 0;

      const sign: -1 | 1 = primary > 0 ? 1 : -1;
      const abs = Math.abs(primary);
      const now = Number.isFinite(sample.timeStamp) ? sample.timeStamp : 0;
      const dt = lastTime === undefined ? Infinity : Math.max(0, now - lastTime);

      if (dt >= 65 || sign !== lockedSign) {
        lockedSign = 0;
        if (dt >= 180 || sign !== accSign) acc = 0;
      } else {
        lastTime = now;
        if (now - steppedAt < 200 || abs <= prevAbs * 1.35 || abs < 18) {
          prevAbs = abs;
          return 0;
        }
        lockedSign = 0;
        acc = 0;
      }

      accSign = sign;
      acc += primary;
      prevAbs = abs;
      lastTime = now;

      const threshold = sample.deltaMode === 1 || sample.deltaMode === 2 ? 4 : 24;
      if (Math.abs(acc) < threshold) return 0;

      acc = 0;
      lockedSign = sign;
      steppedAt = now;
      return sign;
    },
  };
}

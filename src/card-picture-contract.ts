import { COMMENT_IMAGE_MAX_BYTES, COMMENT_IMAGE_MAX_DIMENSION } from './comment-image-contract';

/** The iframe viewport and hit regions are in CSS pixels. The PNG uses scale. */
export interface CardRegion { id: string; controlKey?: string; x: number; y: number; width: number; height: number }
export interface CardPicture {
  picture: Blob;
  width: number;
  height: number;
  scale: number;
  version: string;
  /** Derived by the host from the SDK compact surface declaration. */
  bare?: boolean;
  /** The captured SDK branch was displaying settled content or its valid empty state. */
  usageContent?: boolean;
  /** Absolute monotonic time of the first coalesced mutation; absent for size-only or initial captures. */
  changedAt?: number;
  /** Echo of the host's snapshot-address epoch in effect when capture began; absent means 0. */
  epoch?: number;
  regions: CardRegion[];
}

export const MAX_CARD_REGIONS = 64;

export function validCardPicture(value: unknown, generation: string): value is CardPicture {
  if (!value || typeof value !== 'object') return false;
  const p = value as CardPicture;
  const dimension = (n: number) => Number.isFinite(n) && n > 0 && n <= COMMENT_IMAGE_MAX_DIMENSION;
  return p.picture instanceof Blob && p.picture.type === 'image/png' && p.picture.size > 0 && p.picture.size <= COMMENT_IMAGE_MAX_BYTES
    && dimension(p.width) && dimension(p.height) && Number.isFinite(p.scale) && p.scale > 0 && p.scale <= 4
    && (p.changedAt === undefined || (Number.isFinite(p.changedAt) && p.changedAt > 0))
    && (p.epoch === undefined || (Number.isSafeInteger(p.epoch) && p.epoch >= 0))
    && typeof p.version === 'string' && p.version.startsWith(generation + ':') && /^[1-9]\d{0,15}$/.test(p.version.slice(generation.length + 1))
    && Array.isArray(p.regions) && p.regions.length <= MAX_CARD_REGIONS && p.regions.every((r, i) =>
      r && r.id === String(i) && (r.controlKey === undefined || (typeof r.controlKey === 'string' && r.controlKey.length <= generation.length + 18 && r.controlKey.startsWith(generation + ':')))
      && Number.isFinite(r.x) && r.x >= 0 && Number.isFinite(r.y) && r.y >= 0
      && dimension(r.width) && r.x + r.width <= p.width + 0.01 && dimension(r.height) && r.y + r.height <= p.height + 0.01);
}

/**
 * Single-clock TextFold word/piece morph, bubble viewport, and edge-rail transition.
 * Word tokenization, weighted sequence alignment, and grouped compositor stage
 * adapted from chenxiachan/textfold reader.js & tokens.py (Apache-2.0).
 * Native Chat owns reading position and bottom-follow throughout the resize.
 */
import { nativeMotionPolicy } from './canvas-motion';

const DUR = 400;
const SNAPSHOT = 'data-worka-reply-fold-snapshot';
const GROUP_ATTR = 'data-worka-reply-fold-group';
const MAX_FINE_TOKENS = 900;

const IGNORE_SELECTOR = [
  `[${SNAPSHOT}]`,
  '[data-worka-reply-fold-decoration]',
  '[data-worka-reply-fold-rail]',
  '[data-worka-reply-fold-toggle]',
  '[data-worka-reply-fold-anchor]',
  '[data-worka-reply-fold-empty]',
  '[data-worka-dom-stack-chrome]',
  '[data-worka-dom-stack-hidden]',
].join(', ');

const PROSE_BLOCK_SELECTOR = 'p, li, h1, h2, h3, h4, h5, h6, blockquote, pre, table, hr';
const INLINE_ATOM_SELECTOR = '[data-worka-object-tag], a[href]:not([data-worka-reply-fold-toggle]), code, kbd';

const CJK_CHAR_RE = /[\u3040-\u30ff\u31f0-\u31ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff66-\uff9f]/;
const WORD_CHAR_RE = /[\p{L}\p{N}]/u;
const TOKEN_RE = /[\u3040-\u30ff\u31f0-\u31ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff66-\uff9f]|\d+(?:[.,–—-]\d+)*%?|\p{L}(?:[\p{L}\p{M}\d'’_-]*[\p{L}\p{M}\d])?|\S/gu;

const EN_STOPWORDS = new Set([
  'the', 'a', 'an', 'of', 'to', 'in', 'is', 'are', 'was', 'were', 'be', 'been',
  'and', 'or', 'that', 'this', 'these', 'those', 'it', 'its', 'for', 'on', 'with',
  'as', 'by', 'at', 'from', 'into', 'than', 'then', 'can', 'not', 'but', 'also',
]);
const CJK_STOPWORDS = new Set([...'的了是在和与或这那就也都而及其之对中为把被让给向从于并但']);
const OPEN_PUNCT = new Set(['「', '『', '（', '(', '[', '【', '《', '“', '‘', '"']);
const CLOSE_OR_STOP_PUNCT = new Set(['」', '』', '）', ')', ']', '】', '》', '”', '’', '"', '。', '，', '、', '；', '：', '！', '？', '.', ',', ';', ':', '!', '?']);

interface TextStyleSpec {
  readonly key: string;
  readonly css: string;
}

interface StagePiece {
  readonly kind: 'word' | 'punct' | 'atom' | 'block';
  readonly text: string;
  readonly norm: string;
  readonly isCjk: boolean;
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly blockId: number;
  readonly blockTop: number;
  readonly opacity: number;
  readonly style: TextStyleSpec;
  readonly textNode?: Text;
  readonly startOffset?: number;
  readonly endOffset?: number;
  readonly clone?: HTMLElement;
}

interface GallerySnapshot {
  readonly el: HTMLElement;
  readonly key: string;
  readonly x: number;
  readonly y: number;
}

interface ExtractedSlot {
  readonly pieces: readonly StagePiece[];
  readonly galleries: readonly GallerySnapshot[];
}

export interface ReplyFoldTransition {
  readonly slot: HTMLElement;
  readonly slotRect: DOMRect;
  readonly railProgress: number;
  readonly before: ExtractedSlot;
  readonly prevStyles: {
    readonly position: string;
    readonly width: string;
    readonly height: string;
    readonly boxSizing: string;
    readonly overflow: string;
  };
  committed: boolean;
  safetyTimer?: number;
}

const activeMotion = new WeakMap<HTMLElement, {
  capture: () => ExtractedSlot;
  cancel: () => void;
  bindRail: (draw: (progress: number) => void) => void;
}>();

/** Streaming may rebuild the Markdown marker while this slot's clock survives. */
export function resumeReplyFoldRail(slot: HTMLElement, draw: (progress: number) => void): boolean {
  const motion = activeMotion.get(slot);
  if (!motion) return false;
  motion.bindRail(draw);
  return true;
}

/** Exact cubic-bezier(0.2, 0.8, 0.2, 1) solver (TextFold's --ease curve). */
export function easeTextFold(t: number): number {
  if (t <= 0) return 0;
  if (t >= 1) return 1;
  const x1 = 0.2, y1 = 0.8, x2 = 0.2, y2 = 1.0;
  const cx = 3 * x1, bx = 3 * (x2 - x1) - cx, ax = 1 - cx - bx;
  const cy = 3 * y1, by = 3 * (y2 - y1) - cy, ay = 1 - cy - by;
  const sampleX = (u: number) => ((ax * u + bx) * u + cx) * u;
  const sampleSlope = (u: number) => (3 * ax * u + 2 * bx) * u + cx;
  const sampleY = (u: number) => ((ay * u + by) * u + cy) * u;

  let u = t;
  for (let i = 0; i < 6; i++) {
    const err = sampleX(u) - t;
    if (Math.abs(err) < 1e-5) break;
    const slope = sampleSlope(u);
    if (Math.abs(slope) < 1e-5) break;
    u = Math.max(0, Math.min(1, u - err / slope));
  }
  return sampleY(u);
}

function smooth01(t: number): number {
  if (t <= 0) return 0;
  if (t >= 1) return 1;
  return t * t * (3 - 2 * t);
}

function contentElements(slot: HTMLElement): HTMLElement[] {
  const view = slot.ownerDocument.defaultView;
  const out: HTMLElement[] = [];
  for (const child of slot.children) {
    if (!(child instanceof HTMLElement)
      || child.hasAttribute(SNAPSHOT)
      || child.hasAttribute('data-worka-reply-fold-decoration')
      || child.hasAttribute('data-worka-reply-fold-toggle')
      || child.hasAttribute('data-worka-reply-fold-anchor')
      || child.hasAttribute('data-worka-reply-fold-empty')) continue;
    // Native slots may be display:contents. Hide/lock their real boxes without
    // wrapping or moving React-owned nodes (including image galleries).
    if (view?.getComputedStyle(child).display === 'contents') out.push(...contentElements(child));
    else out.push(child);
  }
  return out;
}

function isIgnoredElement(el: Element): boolean {
  return el.hasAttribute(SNAPSHOT)
    || el.hasAttribute('data-worka-reply-fold-decoration')
    || el.hasAttribute('data-worka-reply-fold-rail')
    || el.hasAttribute('data-worka-reply-fold-toggle')
    || el.hasAttribute('data-worka-reply-fold-anchor')
    || el.hasAttribute('data-worka-reply-fold-empty')
    || el.hasAttribute('data-worka-dom-stack-chrome')
    || el.hasAttribute('data-worka-dom-stack-hidden');
}

function normalizeAtomText(text: string): string {
  return text
    .replace(/…/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function normalizeWordToken(text: string, isCjk: boolean): string {
  if (isCjk) return CJK_STOPWORDS.has(text) ? '' : text;
  const cleaned = text.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}%]+$/gu, '').toLowerCase();
  if (!cleaned || EN_STOPWORDS.has(cleaned)) return '';
  if (cleaned.length > 3 && cleaned.endsWith('s') && !cleaned.endsWith('ss') && /^[a-z]+$/.test(cleaned)) {
    return cleaned.slice(0, -1);
  }
  return cleaned;
}

function readTextStyle(el: HTMLElement, view: Window | null, cache: Map<HTMLElement, TextStyleSpec>): TextStyleSpec {
  const hit = cache.get(el);
  if (hit) return hit;
  if (!view) {
    const fallback = { key: el.tagName, css: '' };
    cache.set(el, fallback);
    return fallback;
  }
  const cs = view.getComputedStyle(el);
  const weightNum = Number.parseFloat(cs.fontWeight);
  const weightBucket = Number.isFinite(weightNum) ? (weightNum >= 550 ? 'b' : 'n') : cs.fontWeight;
  const deco = cs.textDecorationLine && cs.textDecorationLine !== 'none' ? `text-decoration:${cs.textDecorationLine};` : '';
  const css = [
    cs.fontStyle && cs.fontStyle !== 'normal' ? `font-style:${cs.fontStyle};` : '',
    cs.fontWeight ? `font-weight:${cs.fontWeight};` : '',
    cs.fontSize ? `font-size:${cs.fontSize};` : '',
    cs.fontFamily ? `font-family:${cs.fontFamily};` : '',
    cs.fontVariantNumeric && cs.fontVariantNumeric !== 'normal' ? `font-variant-numeric:${cs.fontVariantNumeric};` : '',
    cs.color ? `color:${cs.color};` : '',
    cs.letterSpacing && cs.letterSpacing !== 'normal' ? `letter-spacing:${cs.letterSpacing};` : '',
    deco,
  ].join('');
  const key = `${cs.fontStyle}|${weightBucket}|${cs.fontSize}|${cs.fontFamily}|${cs.color}`;
  const spec = { key, css };
  cache.set(el, spec);
  return spec;
}

function sanitizeClone(source: HTMLElement): HTMLElement {
  const clone = source.cloneNode(true) as HTMLElement;
  clone.removeAttribute('id');
  for (const child of clone.querySelectorAll('[id]')) child.removeAttribute('id');
  for (const child of clone.querySelectorAll(IGNORE_SELECTOR)) child.remove();
  return clone;
}

function styleAtomClone(clone: HTMLElement, source: HTMLElement, view: Window | null, w: number, h: number, measured: boolean): TextStyleSpec {
  if (!view) {
    Object.assign(clone.style, {
      position: 'absolute',
      margin: '0',
      pointerEvents: 'none',
    });
    return { key: `atom:${source.tagName}`, css: '' };
  }
  const cs = view.getComputedStyle(source);
  Object.assign(clone.style, {
    position: 'absolute',
    margin: '0',
    boxSizing: 'border-box',
    pointerEvents: 'none',
    display: cs.display === 'inline' ? 'inline-block' : cs.display,
    alignItems: cs.alignItems,
    gap: cs.gap,
    fontStyle: cs.fontStyle,
    fontWeight: cs.fontWeight,
    fontSize: cs.fontSize,
    lineHeight: cs.lineHeight,
    fontFamily: cs.fontFamily,
    color: cs.color,
    backgroundColor: cs.backgroundColor,
    borderRadius: cs.borderRadius,
    padding: cs.padding,
    borderTop: `${cs.borderTopWidth} ${cs.borderTopStyle} ${cs.borderTopColor}`,
    borderRight: `${cs.borderRightWidth} ${cs.borderRightStyle} ${cs.borderRightColor}`,
    borderBottom: `${cs.borderBottomWidth} ${cs.borderBottomStyle} ${cs.borderBottomColor}`,
    borderLeft: `${cs.borderLeftWidth} ${cs.borderLeftStyle} ${cs.borderLeftColor}`,
    boxShadow: cs.boxShadow,
    letterSpacing: cs.letterSpacing,
    textDecorationLine: cs.textDecorationLine,
    whiteSpace: cs.whiteSpace === 'normal' ? 'nowrap' : cs.whiteSpace,
    ...(measured && w > 0 && h > 0 ? { width: `${w}px`, height: `${h}px` } : {}),
  });
  const key = `atom:${source.tagName}|${cs.fontSize}|${cs.color}|${cs.backgroundColor}`;
  return { key, css: '' };
}

function isStandaloneGallery(el: HTMLElement): boolean {
  if (el.hasAttribute('data-worka-image-stack') || el.hasAttribute('data-worka-dom-stack-head')) return true;
  return Boolean(el.querySelector('img'))
    && !el.matches(PROSE_BLOCK_SELECTOR)
    && !el.querySelector(PROSE_BLOCK_SELECTOR);
}

function isAtomicProseBlock(el: HTMLElement): boolean {
  const tag = el.tagName;
  if (tag === 'PRE' || tag === 'TABLE' || tag === 'HR' || /^H[1-6]$/.test(tag)) return true;
  if (tag === 'LI' || tag === 'BLOCKQUOTE') {
    return !el.querySelector('ul, ol, pre, table, p');
  }
  if (tag === 'P') return true;
  return false;
}

function estimateTokenWidth(text: string): number {
  let width = 0;
  for (const ch of text) {
    width += CJK_CHAR_RE.test(ch) ? 14 : 7.5;
  }
  return Math.max(8, width);
}

function extractSlotPieces(slot: HTMLElement, slotRect: DOMRect): ExtractedSlot {
  const doc = slot.ownerDocument;
  const view = doc.defaultView;
  const ox = slotRect.left + (slot.clientLeft || 0);
  const oy = slotRect.top + (slot.clientTop || 0);
  const availWidth = Math.max(160, slotRect.width || 320);

  const pieces: StagePiece[] = [];
  const galleries: GallerySnapshot[] = [];
  const galleryCounts = new Map<string, number>();
  const styleCache = new Map<HTMLElement, TextStyleSpec>();
  const range = doc.createRange();

  let blockSeq = 0;
  let synX = 0;
  let synY = 0;
  const synLineH = 20;

  const advanceSynBlock = () => {
    if (synX > 0) {
      synX = 0;
      synY += synLineH + 4;
    } else if (blockSeq > 0) {
      synY += 4;
    }
  };

  const placeSynthetic = (tokenWidth: number, spaceAfter: boolean) => {
    if (synX > 0 && synX + tokenWidth > availWidth) {
      synX = 0;
      synY += synLineH;
    }
    const x = synX;
    const y = synY;
    synX += tokenWidth + (spaceAfter ? 4 : 0);
    return { x, y, w: tokenWidth, h: 18 };
  };

  const recordBlockPiece = (el: HTMLElement, blockId: number) => {
    const r = el.getBoundingClientRect();
    const measured = r.width > 0 && r.height > 0;
    const x = measured ? r.left - ox : 0;
    const y = measured ? r.top - oy : synY;
    const w = measured ? r.width : availWidth;
    const h = measured ? r.height : 36;
    if (!measured) synY += h + 6;
    const clone = sanitizeClone(el);
    const style = styleAtomClone(clone, el, view, w, h, measured);
    if (el.tagName === 'PRE' || el.tagName === 'TABLE') {
      clone.style.whiteSpace = el.tagName === 'PRE' ? 'pre-wrap' : 'normal';
      clone.style.overflow = 'hidden';
    }
    const normText = normalizeAtomText(el.textContent ?? '').slice(0, 64);
    pieces.push({
      kind: 'block',
      text: el.textContent ?? '',
      norm: normText ? `block:${el.tagName}:${normText}` : `block:${el.tagName}`,
      isCjk: false,
      x,
      y,
      w,
      h,
      blockId,
      blockTop: y,
      opacity: 1,
      style,
      clone,
    });
  };

  const walkInline = (node: Node, blockId: number, blockTop: number) => {
    if (node.nodeType === Node.TEXT_NODE) {
      const textNode = node as Text;
      const raw = textNode.data;
      if (!raw || !raw.trim()) return;
      const parentEl = textNode.parentElement ?? slot;
      const style = readTextStyle(parentEl, view, styleCache);
      TOKEN_RE.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = TOKEN_RE.exec(raw)) !== null) {
        const token = match[0]!;
        const start = match.index;
        const end = start + token.length;
        const spaceAfter = end < raw.length && /\s/.test(raw[end]!);
        let x = 0, y = 0, w = 0, h = 0;
        if (pieces.length < MAX_FINE_TOKENS) {
          range.setStart(textNode, start);
          range.setEnd(textNode, end);
          const rr = range.getBoundingClientRect();
          if (rr.width > 0 && rr.height > 0) {
            x = rr.left - ox;
            y = rr.top - oy;
            w = rr.width;
            h = rr.height;
          } else {
            const syn = placeSynthetic(estimateTokenWidth(token), spaceAfter);
            x = syn.x; y = syn.y; w = syn.w; h = syn.h;
          }
        } else {
          const syn = placeSynthetic(estimateTokenWidth(token), spaceAfter);
          x = syn.x; y = syn.y; w = syn.w; h = syn.h;
        }
        const isCjk = CJK_CHAR_RE.test(token);
        const isWord = isCjk || WORD_CHAR_RE.test(token);
        pieces.push({
          kind: isWord ? 'word' : 'punct',
          text: token,
          norm: isWord ? normalizeWordToken(token, isCjk) : '',
          isCjk,
          x,
          y,
          w,
          h,
          blockId,
          blockTop,
          opacity: 1,
          style,
          textNode,
          startOffset: start,
          endOffset: end,
        });
      }
      return;
    }

    if (!(node instanceof HTMLElement) || isIgnoredElement(node) || node.hidden) return;
    if (view) {
      const cs = view.getComputedStyle(node);
      if (cs.display === 'none' || cs.visibility === 'hidden') return;
    }

    if (node.matches(INLINE_ATOM_SELECTOR)) {
      const clientRects = node.getClientRects();
      const multilinePlainLink = node.tagName === 'A'
        && !node.hasAttribute('data-worka-object-tag')
        && clientRects.length > 1;
      if (!multilinePlainLink) {
        const r = node.getBoundingClientRect();
        const measured = r.width > 0 && r.height > 0;
        const nextSib = node.nextSibling;
        const spaceAfter = nextSib?.nodeType === Node.TEXT_NODE && /^\s/.test((nextSib as Text).data);
        const syn = measured ? null : placeSynthetic(estimateTokenWidth(node.textContent ?? '') + 14, Boolean(spaceAfter));
        const x = measured ? r.left - ox : syn!.x;
        const y = measured ? r.top - oy : syn!.y;
        const w = measured ? r.width : syn!.w;
        const h = measured ? r.height : syn!.h;
        const clone = sanitizeClone(node);
        const style = styleAtomClone(clone, node, view, w, h, measured);
        const href = node.getAttribute('href') ?? '';
        const text = node.textContent ?? '';
        const norm = node.hasAttribute('data-worka-object-tag')
          ? `tag:${href || normalizeAtomText(text)}`
          : node.tagName === 'A'
            ? `link:${href}|${normalizeAtomText(text)}`
            : `code:${text.trim()}`;
        pieces.push({
          kind: 'atom',
          text,
          norm,
          isCjk: false,
          x,
          y,
          w,
          h,
          blockId,
          blockTop,
          opacity: 1,
          style,
          clone,
        });
        return;
      }
    }

    for (const child of node.childNodes) {
      walkInline(child, blockId, blockTop);
    }
  };

  const maybeAddListMarker = (li: HTMLElement, blockId: number, firstPieceBefore: number, blockTop: number) => {
    if (!view || pieces.length <= firstPieceBefore) return;
    const cs = view.getComputedStyle(li);
    if (!cs.listStyleType || cs.listStyleType === 'none' || cs.listStylePosition === 'inside') return;
    const first = pieces[firstPieceBefore]!;
    const parent = li.parentElement;
    let marker = '•';
    if (parent?.tagName === 'OL') {
      const startAttr = Number.parseInt(parent.getAttribute('start') ?? '1', 10);
      const base = Number.isFinite(startAttr) ? startAttr : 1;
      const items = [...parent.children].filter(c => c.tagName === 'LI');
      const idx = Math.max(0, items.indexOf(li));
      marker = `${base + idx}.`;
    }
    const fontSize = Number.parseFloat(cs.fontSize) || 14;
    const style = readTextStyle(li, view, styleCache);
    pieces.splice(firstPieceBefore, 0, {
      kind: 'punct',
      text: marker,
      norm: '',
      isCjk: false,
      x: Math.max(0, first.x - fontSize * (marker.length > 1 ? 1.35 : 1.05)),
      y: first.y,
      w: fontSize * 0.9,
      h: first.h,
      blockId,
      blockTop,
      opacity: 1,
      style,
    });
  };

  const visitContainer = (container: HTMLElement) => {
    for (const child of container.childNodes) {
      if (child.nodeType === Node.TEXT_NODE) {
        if ((child as Text).data?.trim()) {
          const blockId = blockSeq++;
          advanceSynBlock();
          walkInline(child, blockId, synY);
        }
        continue;
      }
      if (!(child instanceof HTMLElement) || isIgnoredElement(child) || child.hidden) continue;
      if (view) {
        const cs = view.getComputedStyle(child);
        if (cs.display === 'none' || cs.visibility === 'hidden') continue;
      }

      if (isStandaloneGallery(child)) {
        const r = child.getBoundingClientRect();
        const base = `GALLERY:${child.querySelectorAll('img').length}`;
        const count = galleryCounts.get(base) ?? 0;
        galleryCounts.set(base, count + 1);
        galleries.push({
          el: child,
          key: `${base}#${count}`,
          x: r.width > 0 || r.height > 0 ? r.left - ox : 0,
          y: r.width > 0 || r.height > 0 ? r.top - oy : synY,
        });
        if (!r.width && !r.height) synY += 48;
        continue;
      }

      if (child.tagName === 'PRE' || child.tagName === 'TABLE' || child.tagName === 'HR') {
        const blockId = blockSeq++;
        advanceSynBlock();
        recordBlockPiece(child, blockId);
        continue;
      }

      if (isAtomicProseBlock(child)) {
        const blockId = blockSeq++;
        advanceSynBlock();
        const r = child.getBoundingClientRect();
        const blockTop = r.width > 0 && r.height > 0 ? r.top - oy : synY;
        if (pieces.length >= MAX_FINE_TOKENS) {
          recordBlockPiece(child, blockId);
          continue;
        }
        const beforeIdx = pieces.length;
        walkInline(child, blockId, blockTop);
        if (child.tagName === 'LI') maybeAddListMarker(child, blockId, beforeIdx, blockTop);
        else if (child.closest('li') && child.parentElement?.tagName === 'LI') {
          const li = child.parentElement;
          const firstChildBlock = [...li.children].find(c => c instanceof HTMLElement && !isIgnoredElement(c));
          if (firstChildBlock === child) maybeAddListMarker(li, blockId, beforeIdx, blockTop);
        }
        continue;
      }

      if (child.matches(INLINE_ATOM_SELECTOR)) {
        const blockId = blockSeq++;
        advanceSynBlock();
        walkInline(child, blockId, synY);
        continue;
      }

      visitContainer(child);
    }
  };

  visitContainer(slot);
  return { pieces, galleries };
}

/**
 * Align surviving tokens across brief <-> expanded via weighted LCS + phrase bridging,
 * adapted from chenxiachan/textfold tokens.py & ladder.py.
 */
function alignPieces(before: readonly StagePiece[], after: readonly StagePiece[]): Map<number, number> {
  const matched = new Map<number, number>();
  const usedAfter = new Set<number>();

  // 1. Named atoms (Worka object tags, links, inline code, standalone blocks) carry
  // persistent identity across sentence reorderings, matching chenxiachan/textfold reader.js atoms.
  const afterAtoms = new Map<string, number[]>();
  for (let j = 0; j < after.length; j++) {
    const pb = after[j]!;
    if ((pb.kind === 'atom' || pb.kind === 'block') && pb.norm) {
      let list = afterAtoms.get(pb.norm);
      if (!list) {
        list = [];
        afterAtoms.set(pb.norm, list);
      }
      list.push(j);
    }
  }
  const atomCursor = new Map<string, number>();
  for (let i = 0; i < before.length; i++) {
    const pa = before[i]!;
    if ((pa.kind === 'atom' || pa.kind === 'block') && pa.norm) {
      const list = afterAtoms.get(pa.norm);
      const cur = atomCursor.get(pa.norm) ?? 0;
      if (list && cur < list.length) {
        const j = list[cur]!;
        atomCursor.set(pa.norm, cur + 1);
        matched.set(i, j);
        usedAfter.add(j);
      }
    }
  }

  // 2. Prose words & CJK characters align in reading order via bigram-weighted LCS.
  const idxA: number[] = [];
  const idxB: number[] = [];
  for (let i = 0; i < before.length; i++) {
    if (!matched.has(i) && before[i]!.norm) idxA.push(i);
  }
  for (let j = 0; j < after.length; j++) {
    if (!usedAfter.has(j) && after[j]!.norm) idxB.push(j);
  }

  const n = idxA.length;
  const m = idxB.length;
  const rawPairs: Array<[number, number]> = [];

  if (n > 0 && m > 0) {
    const stride = m + 1;
    const dp = new Int32Array((n + 1) * stride);
    const weight = (u: number, v: number): number => {
      const pa = before[idxA[u]!]!;
      if (!pa.isCjk) return 12;
      const contiguousNext = u + 1 < n
        && v + 1 < m
        && before[idxA[u + 1]!]!.norm === after[idxB[v + 1]!]!.norm
        && idxA[u + 1]! - idxA[u]! <= 2
        && idxB[v + 1]! - idxB[v]! <= 2;
      return contiguousNext ? 17 : 3;
    };

    for (let u = n - 1; u >= 0; u--) {
      const normU = before[idxA[u]!]!.norm;
      const row = u * stride;
      const nextRow = (u + 1) * stride;
      for (let v = m - 1; v >= 0; v--) {
        const skipA = dp[nextRow + v]!;
        const skipB = dp[row + v + 1]!;
        let best = skipA >= skipB ? skipA : skipB;
        if (normU === after[idxB[v]!]!.norm) {
          const take = weight(u, v) + dp[nextRow + v + 1]!;
          if (take >= best) best = take;
        }
        dp[row + v] = best;
      }
    }

    let u = 0;
    let v = 0;
    while (u < n && v < m) {
      const normU = before[idxA[u]!]!.norm;
      const row = u * stride;
      const nextRow = (u + 1) * stride;
      if (normU === after[idxB[v]!]!.norm && dp[row + v]! === weight(u, v) + dp[nextRow + v + 1]!) {
        rawPairs.push([idxA[u]!, idxB[v]!]);
        u++;
        v++;
      } else if (dp[nextRow + v]! >= dp[row + v + 1]!) {
        u++;
      } else {
        v++;
      }
    }
  }

  // Filter isolated 1-character CJK coincidences while preserving multi-char CJK words/phrases,
  // opening anchors, Latin words, and numbers.
  for (let k = 0; k < rawPairs.length; k++) {
    const [i, j] = rawPairs[k]!;
    const pa = before[i]!;
    if (pa.isCjk && pa.kind === 'word') {
      const prev = k > 0 ? rawPairs[k - 1]! : null;
      const next = k + 1 < rawPairs.length ? rawPairs[k + 1]! : null;
      const linkedPrev = (prev !== null && i - prev[0] <= 2 && j - prev[1] <= 2)
        || (matched.has(i - 1) && Math.abs((matched.get(i - 1) ?? -99) - j) <= 2);
      const linkedNext = (next !== null && next[0] - i <= 2 && next[1] - j <= 2)
        || (matched.has(i + 1) && Math.abs((matched.get(i + 1) ?? -99) - j) <= 2);
      const openingAnchor = i < 4 && j < 4;
      if (!linkedPrev && !linkedNext && !openingAnchor) continue;
    }
    matched.set(i, j);
    usedAfter.add(j);
  }

  // Bridge exact short gaps (stopwords, internal punctuation/quotes) inside contiguous phrases.
  const sorted = [...matched.entries()].sort((a, b) => a[0] - b[0]);
  for (let k = 0; k + 1 < sorted.length; k++) {
    const [i0, j0] = sorted[k]!;
    const [i1, j1] = sorted[k + 1]!;
    const span = i1 - i0;
    if (span > 1 && span <= 4 && j1 - j0 === span) {
      let exact = true;
      for (let d = 1; d < span; d++) {
        if (before[i0 + d]!.text.toLowerCase() !== after[j0 + d]!.text.toLowerCase()
          || matched.has(i0 + d)
          || usedAfter.has(j0 + d)) {
          exact = false;
          break;
        }
      }
      if (exact) {
        for (let d = 1; d < span; d++) {
          matched.set(i0 + d, j0 + d);
          usedAfter.add(j0 + d);
        }
      }
    }
  }

  // Attach paired opening/closing punctuation around matched phrases (e.g. 「略过」, (decide), 。).
  for (const [i, j] of [...matched.entries()].sort((a, b) => a[0] - b[0])) {
    if (i > 0 && j > 0 && !matched.has(i - 1) && !usedAfter.has(j - 1)) {
      const prevText = before[i - 1]!.text;
      if (OPEN_PUNCT.has(prevText) && prevText === after[j - 1]!.text) {
        matched.set(i - 1, j - 1);
        usedAfter.add(j - 1);
      }
    }
    if (i + 1 < before.length && j + 1 < after.length && !matched.has(i + 1) && !usedAfter.has(j + 1)) {
      const nextText = before[i + 1]!.text;
      if (CLOSE_OR_STOP_PUNCT.has(nextText) && nextText === after[j + 1]!.text) {
        matched.set(i + 1, j + 1);
        usedAfter.add(j + 1);
      }
    }
  }

  // Bound plain-prose travel distance by phrase length (matching TextFold's unit-local word alignment
  // while keeping named atoms like `code`, links, and Worka object tags unrestricted).
  const ordered = [...matched.entries()].sort((a, b) => a[0] - b[0]);
  let runStart = 0;
  while (runStart < ordered.length) {
    let runEnd = runStart + 1;
    while (
      runEnd < ordered.length
      && ordered[runEnd]![0] - ordered[runEnd - 1]![0] === 1
      && ordered[runEnd]![1] - ordered[runEnd - 1]![1] === 1
    ) {
      runEnd++;
    }
    const run = ordered.slice(runStart, runEnd);
    const hasAtom = run.some(([i]) => before[i]!.kind === 'atom' || before[i]!.kind === 'block');
    if (!hasAtom) {
      const charLen = run.reduce((sum, [i]) => sum + (before[i]!.kind === 'word' ? before[i]!.text.length : 0), 0);
      const [firstI, firstJ] = run[0]!;
      const pa = before[firstI]!;
      const pb = after[firstJ]!;
      const dist = Math.hypot(pa.x - pb.x, pa.y - pb.y);
      const maxDist = charLen >= 7 ? Infinity : charLen >= 4 ? 320 : 200;
      if (dist > maxDist) {
        for (const [i] of run) matched.delete(i);
      }
    }
    runStart = runEnd;
  }

  return matched;
}

function appendGroupMembers(
  doc: Document,
  groupEl: HTMLElement,
  entries: ReadonlyArray<{ readonly piece: StagePiece; readonly x: number; readonly y: number }>,
  outMembers: Array<{ basePiece: StagePiece; baseX: number; baseY: number }>,
): void {
  let k = 0;
  while (k < entries.length) {
    const cur = entries[k]!;
    const p0 = cur.piece;
    if (!p0.clone && p0.textNode && p0.startOffset !== undefined && p0.endOffset !== undefined) {
      let endIdx = k + 1;
      let endOffset = p0.endOffset;
      let wSum = p0.w;
      while (endIdx < entries.length) {
        const nxt = entries[endIdx]!;
        const pn = nxt.piece;
        if (
          pn.clone
          || pn.textNode !== p0.textNode
          || pn.startOffset === undefined
          || pn.endOffset === undefined
          || pn.style.key !== p0.style.key
          || pn.startOffset < endOffset
          || pn.startOffset - endOffset > 2
          || Math.abs(nxt.y - cur.y) > 2.5
        ) {
          break;
        }
        const between = p0.textNode.data.slice(endOffset, pn.startOffset);
        if (between && !/^[ \t]*$/.test(between)) break;
        wSum = (nxt.x - cur.x) + pn.w;
        endOffset = pn.endOffset;
        endIdx++;
      }
      if (endIdx > k + 1) {
        const mergedText = p0.textNode.data.slice(p0.startOffset, endOffset);
        const mergedPiece: StagePiece = {
          ...p0,
          text: mergedText,
          w: wSum,
          textNode: undefined,
          startOffset: undefined,
          endOffset: undefined,
        };
        groupEl.appendChild(createPieceNode(doc, mergedPiece, cur.x, cur.y));
        // Keep individual base pieces in `outMembers` so mid-flight reversal can still align word-by-word!
        for (let m = k; m < endIdx; m++) {
          outMembers.push({ basePiece: entries[m]!.piece, baseX: entries[m]!.x, baseY: entries[m]!.y });
        }
        k = endIdx;
        continue;
      }
    }
    groupEl.appendChild(createPieceNode(doc, p0, cur.x, cur.y));
    outMembers.push({ basePiece: p0, baseX: cur.x, baseY: cur.y });
    k++;
  }
}

function createPieceNode(doc: Document, piece: StagePiece, x: number, y: number): HTMLElement {
  if (piece.clone) {
    const node = piece.clone.cloneNode(true) as HTMLElement;
    node.style.left = `${x}px`;
    node.style.top = `${y}px`;
    return node;
  }
  const span = doc.createElement('span');
  span.textContent = piece.text;
  span.style.cssText = `${piece.style.css}position:absolute;left:${x}px;top:${y}px;margin:0;padding:0;white-space:pre;line-height:normal;pointer-events:none;`;
  return span;
}

function canShareSingleCopy(a: StagePiece, b: StagePiece): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'atom' || a.kind === 'block') {
    return a.style.key === b.style.key && Math.abs(a.w - b.w) <= 3 && Math.abs(a.h - b.h) <= 3;
  }
  return a.style.key === b.style.key;
}

function resolveAssistantBox(row: HTMLElement): HTMLElement {
  const slotNode = row.querySelector<HTMLElement>(':scope > [data-slot="conversation.chat.node"]');
  if (!slotNode) return row;
  // Animate the same Markdown block while its outer native slot switches between
  // display:contents and a clipped, moving stack card. The skin owns neither text nor height.
  const view = row.ownerDocument.defaultView;
  if ((view?.getComputedStyle(slotNode).display === 'contents' || slotNode.hasAttribute('data-worka-mascot-message-bubble'))
    && slotNode.firstElementChild instanceof HTMLElement) {
    return slotNode.firstElementChild;
  }
  return slotNode;
}

export function findTurnAssistantSlot(origin: HTMLElement, turn: number): HTMLElement | null {
  const doc = origin.ownerDocument;
  const directRow = origin.closest<HTMLElement>('[data-chat-flow-kind="assistant-step"]:not([data-chat-group-part="reasoning"])');
  if (directRow) return resolveAssistantBox(directRow);
  const scope = origin.closest<HTMLElement>('[data-worka-history-current]')
    ?? origin.closest<HTMLElement>('[data-chat-flow]')
    ?? doc;
  const rows = scope.querySelectorAll<HTMLElement>(
    `[data-chat-flow-kind="assistant-step"][data-chat-turn="${turn}"]:not([data-chat-group-part="reasoning"])`,
  );
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i]!;
    if (row.hasAttribute('data-turn-process-hidden') || row.closest('[hidden]')) continue;
    return resolveAssistantBox(row);
  }
  return null;
}

export function beginReplyFoldTransition(
  origin: HTMLElement,
  turn: number,
  wasExpanded: boolean,
): ReplyFoldTransition | null {
  const doc = origin.ownerDocument;
  const view = doc.defaultView;
  if (!view || typeof view.requestAnimationFrame !== 'function' || nativeMotionPolicy.reduced(doc)) return null;
  const slot = findTurnAssistantSlot(origin, turn);
  if (!slot) return null;

  // Capture visible dimensions, rail progress, and mid-flight piece coordinates
  // BEFORE cancelling an interrupted fold so reversals are C0 continuous.
  const slotRect = slot.getBoundingClientRect();
  const previous = activeMotion.get(slot);
  const interrupted = previous?.capture() ?? null;
  const currentProgress = Number(origin.dataset.workaReplyFoldProgress ?? Number(wasExpanded));
  const railProgress = Number.isFinite(currentProgress) ? Math.max(0, Math.min(1, currentProgress)) : Number(wasExpanded);
  previous?.cancel();
  if (!slotRect.width && !slotRect.height) return null;

  const naturalRect = slot.getBoundingClientRect();
  const before = interrupted ?? extractSlotPieces(slot, naturalRect);
  const prevStyles = {
    position: slot.style.position,
    width: slot.style.width,
    height: slot.style.height,
    boxSizing: slot.style.boxSizing,
    overflow: slot.style.overflow,
  };
  slot.style.position = 'relative';
  slot.style.boxSizing = 'border-box';
  slot.style.width = `${slotRect.width}px`;
  slot.style.height = `${slotRect.height}px`;
  slot.style.overflow = 'hidden';
  const tx: ReplyFoldTransition = {
    slot, slotRect, railProgress,
    before, prevStyles,
    committed: false,
  };
  tx.safetyTimer = view.setTimeout(() => {
    if (!tx.committed) {
      slot.style.position = prevStyles.position;
      slot.style.width = prevStyles.width;
      slot.style.height = prevStyles.height;
      slot.style.boxSizing = prevStyles.boxSizing;
      slot.style.overflow = prevStyles.overflow;
    }
  }, 250);
  return tx;
}

interface AnimatedGroup {
  readonly kind: 'move' | 'out' | 'in' | 'cross-out' | 'cross-in';
  readonly el: HTMLElement;
  readonly dx: number;
  readonly dy: number;
  readonly alpha0: number;
  readonly members: ReadonlyArray<{ readonly basePiece: StagePiece; readonly baseX: number; readonly baseY: number }>;
  curX: number;
  curY: number;
  curOpacity: number;
}

export function commitReplyFoldTransition(
  tx: ReplyFoldTransition,
  _origin: HTMLElement | null,
  expanded: boolean,
  drawRail?: (progress: number) => void,
): void {
  if (tx.committed) return;
  tx.committed = true;
  const { slot, prevStyles } = tx;
  const doc = slot.ownerDocument;
  const view = doc.defaultView;
  if (tx.safetyTimer !== undefined && view) view.clearTimeout(tx.safetyTimer);

  const restoreSlot = () => {
    slot.style.position = prevStyles.position;
    slot.style.width = prevStyles.width;
    slot.style.height = prevStyles.height;
    slot.style.boxSizing = prevStyles.boxSizing;
    slot.style.overflow = prevStyles.overflow;
  };
  if (!view || !slot.isConnected || nativeMotionPolicy.reduced(doc)) {
    restoreSlot();
    drawRail?.(Number(expanded));
    return;
  }

  // Measure target native content once at its destination width before locking slot.
  slot.style.width = prevStyles.width;
  slot.style.boxSizing = prevStyles.boxSizing;
  slot.style.height = 'auto';
  const targetRect = slot.getBoundingClientRect();
  const w0 = tx.slotRect.width;
  const w1 = targetRect.width;
  const h0 = tx.slotRect.height;
  const h1 = targetRect.height;
  const dh = h1 - h0;

  const after = extractSlotPieces(slot, targetRect);
  const matched = alignPieces(tx.before.pieces, after.pieces);
  const matchedAfter = new Set<number>(matched.values());

  // Lock native content blocks at their destination widths and hide native prose
  // while the GPU stage plays, leaving React ownership and surviving galleries intact.
  const targetStyles = new Map<HTMLElement, {
    visibility: string;
    translate: string;
    willChange: string;
    width: string;
    minWidth: string;
    maxWidth: string;
    boxSizing: string;
  }>();
  const rememberStyle = (el: HTMLElement) => {
    if (targetStyles.has(el)) return;
    targetStyles.set(el, {
      visibility: el.style.visibility,
      translate: el.style.translate,
      willChange: el.style.willChange,
      width: el.style.width,
      minWidth: el.style.minWidth,
      maxWidth: el.style.maxWidth,
      boxSizing: el.style.boxSizing,
    });
  };
  for (const el of contentElements(slot)) {
    rememberStyle(el);
    const width = el.getBoundingClientRect().width;
    if (width > 0) {
      el.style.boxSizing = 'border-box';
      el.style.width = el.style.minWidth = el.style.maxWidth = `${width}px`;
    }
    el.style.visibility = 'hidden';
  }
  for (const toggle of slot.querySelectorAll<HTMLElement>('[data-worka-reply-fold-toggle]')) {
    rememberStyle(toggle);
    toggle.style.visibility = 'visible';
  }

  // Match persistent image galleries so real <img> nodes glide in place without cloning or blinking.
  const movingGalleries: Array<{ el: HTMLElement; x1: number; y1: number; dx: number; dy: number; key: string; curX: number; curY: number }> = [];
  for (const afterGal of after.galleries) {
    const prevGal = tx.before.galleries.find(g => g.el === afterGal.el)
      ?? tx.before.galleries.find(g => g.key === afterGal.key);
    rememberStyle(afterGal.el);
    afterGal.el.style.visibility = 'visible';
    if (prevGal) {
      const dx = prevGal.x - afterGal.x;
      const dy = prevGal.y - afterGal.y;
      if (Math.abs(dx) >= 0.5 || Math.abs(dy) >= 0.5) {
        afterGal.el.style.willChange = 'translate';
        afterGal.el.style.translate = `${dx}px ${dy}px`;
      }
      movingGalleries.push({ el: afterGal.el, x1: afterGal.x, y1: afterGal.y, dx, dy, key: afterGal.key, curX: prevGal.x, curY: prevGal.y });
    }
  }

  // Build grouped TextFold compositor stage (adapted from chenxiachan/textfold reader.js buildPair/enterPair).
  const stage = doc.createElement('div');
  stage.setAttribute(SNAPSHOT, '');
  stage.setAttribute('aria-hidden', 'true');
  stage.setAttribute('inert', '');
  Object.assign(stage.style, {
    position: 'absolute',
    inset: '0',
    overflow: 'visible',
    pointerEvents: 'none',
  });

  const groupMap = new Map<string, {
    kind: AnimatedGroup['kind'];
    el: HTMLElement;
    dx: number;
    dy: number;
    alpha0: number;
    pending: Array<{ piece: StagePiece; x: number; y: number }>;
    members: Array<{ basePiece: StagePiece; baseX: number; baseY: number }>;
  }>();
  const groups: AnimatedGroup[] = [];

  const obtainGroup = (key: string, kind: AnimatedGroup['kind'], dx: number, dy: number, alpha0: number) => {
    let g = groupMap.get(key);
    if (!g) {
      const el = doc.createElement('div');
      el.setAttribute(GROUP_ATTR, kind);
      el.style.cssText = 'position:absolute;left:0;top:0;width:0;height:0;pointer-events:none;transform-origin:0 0;will-change:transform,opacity;';
      g = { kind, el, dx, dy, alpha0, pending: [], members: [] };
      groupMap.set(key, g);
    }
    return g;
  };

  const snapHalf = (v: number) => Math.round(v * 2) / 2;

  // 1. Departing (`out`) & surviving (`move` / `cross`) pieces from `before`.
  for (let i = 0; i < tx.before.pieces.length; i++) {
    const a = tx.before.pieces[i]!;
    if (a.opacity <= 0.02) continue;
    const j = matched.get(i);
    if (j === undefined) {
      // Top-anchored proportional fold drift: y=0 never moves above 0; on collapse,
      // lower paragraphs fold upward with the rising bubble bottom instead of leaving dead space.
      const outDy = dh < 0 && h0 > 0 ? Math.min(0, (Math.max(0, a.blockTop) / h0) * dh) : 0;
      const gKey = `out|${a.blockId}|${snapHalf(outDy)}|${a.opacity.toFixed(2)}`;
      const g = obtainGroup(gKey, 'out', 0, outDy, a.opacity);
      g.pending.push({ piece: a, x: a.x, y: a.y });
      continue;
    }

    const b = after.pieces[j]!;
    const dx = a.x - b.x;
    const dy = a.y - b.y;
    if (canShareSingleCopy(a, b)) {
      const qx = snapHalf(dx);
      const qy = snapHalf(dy);
      const alphaKey = a.opacity < 0.99 ? a.opacity.toFixed(2) : '1';
      const gKey = `move|${qx}|${qy}|${alphaKey}`;
      const g = obtainGroup(gKey, 'move', dx, dy, a.opacity);
      g.pending.push({ piece: b, x: b.x, y: b.y });
    } else {
      const gOut = obtainGroup(`xout|${i}`, 'cross-out', b.x - a.x, b.y - a.y, a.opacity);
      gOut.pending.push({ piece: a, x: a.x, y: a.y });

      const gIn = obtainGroup(`xin|${j}`, 'cross-in', dx, dy, 0);
      gIn.pending.push({ piece: b, x: b.x, y: b.y });
    }
  }

  // 2. Newly arriving (`in`) pieces in `after`.
  for (let j = 0; j < after.pieces.length; j++) {
    if (matchedAfter.has(j)) continue;
    const b = after.pieces[j]!;
    // Top line stays anchored at 0; lower paragraphs unfold gently in the same direction as the bubble.
    let inStartDy = 0;
    if (b.blockTop > 2) {
      if (dh > 0 && h1 > 0) {
        inStartDy = -Math.min(20, (b.blockTop / h1) * dh * 0.28);
      } else if (dh < 0 && h1 > 0) {
        inStartDy = Math.min(12, (b.blockTop / h1) * (-dh) * 0.18);
      }
    }
    const gKey = `in|${b.blockId}|${snapHalf(inStartDy)}`;
    const g = obtainGroup(gKey, 'in', 0, inStartDy, 0);
    g.pending.push({ piece: b, x: b.x, y: b.y });
  }

  // Append in painter's order: departing behind arriving behind crisp surviving words/atoms.
  const orderOf = (k: AnimatedGroup['kind']) => (k === 'out' || k === 'cross-out' ? 0 : k === 'in' || k === 'cross-in' ? 1 : 2);
  const built = [...groupMap.values()].sort((a, b) => orderOf(a.kind) - orderOf(b.kind));
  for (const item of built) {
    appendGroupMembers(doc, item.el, item.pending, item.members);
    stage.appendChild(item.el);
    groups.push({
      kind: item.kind,
      el: item.el,
      dx: item.dx,
      dy: item.dy,
      alpha0: item.alpha0,
      members: item.members,
      curX: 0,
      curY: 0,
      curOpacity: item.alpha0,
    });
  }

  const applyFrameAt = (raw: number, p: number) => {
    const rem = 1 - p;
    for (const g of groups) {
      if (g.kind === 'move') {
        const txX = Math.abs(g.dx * rem) < 0.05 ? 0 : g.dx * rem;
        const txY = Math.abs(g.dy * rem) < 0.05 ? 0 : g.dy * rem;
        const alpha = g.alpha0 < 0.999 ? g.alpha0 + (1 - g.alpha0) * smooth01(raw / 0.5) : 1;
        g.curX = txX;
        g.curY = txY;
        g.curOpacity = alpha;
        g.el.style.transform = txX === 0 && txY === 0 ? 'none' : `translate3d(${txX}px, ${txY}px, 0)`;
        g.el.style.opacity = String(alpha);
      } else if (g.kind === 'out') {
        const txY = g.dy * p;
        const alpha = g.alpha0 * (1 - smooth01(raw / 0.46));
        g.curX = 0;
        g.curY = txY;
        g.curOpacity = alpha;
        g.el.style.transform = Math.abs(txY) < 0.05 ? 'none' : `translate3d(0px, ${txY}px, 0)`;
        g.el.style.opacity = String(alpha);
      } else if (g.kind === 'in') {
        const txY = g.dy * rem;
        const alpha = smooth01((raw - 0.34) / 0.66);
        g.curX = 0;
        g.curY = txY;
        g.curOpacity = alpha;
        g.el.style.transform = Math.abs(txY) < 0.05 ? 'none' : `translate3d(0px, ${txY}px, 0)`;
        g.el.style.opacity = String(alpha);
      } else if (g.kind === 'cross-out') {
        const txX = g.dx * p;
        const txY = g.dy * p;
        const alpha = g.alpha0 * (1 - smooth01((raw - 0.20) / 0.45));
        g.curX = txX;
        g.curY = txY;
        g.curOpacity = alpha;
        g.el.style.transform = `translate3d(${txX}px, ${txY}px, 0)`;
        g.el.style.opacity = String(alpha);
      } else {
        const txX = g.dx * rem;
        const txY = g.dy * rem;
        const alpha = smooth01((raw - 0.25) / 0.45);
        g.curX = txX;
        g.curY = txY;
        g.curOpacity = alpha;
        g.el.style.transform = `translate3d(${txX}px, ${txY}px, 0)`;
        g.el.style.opacity = String(alpha);
      }
    }
    for (const gal of movingGalleries) {
      const gx = Math.abs(gal.dx * rem) < 0.05 ? 0 : gal.dx * rem;
      const gy = Math.abs(gal.dy * rem) < 0.05 ? 0 : gal.dy * rem;
      gal.curX = gal.x1 + gx;
      gal.curY = gal.y1 + gy;
      gal.el.style.translate = gx === 0 && gy === 0 ? '' : `${gx}px ${gy}px`;
    }
  };

  applyFrameAt(0, 0);
  slot.style.boxSizing = 'border-box';
  slot.style.width = `${w0}px`;
  slot.style.height = `${h0}px`;
  slot.appendChild(stage);
  // Resizing the native column already updates its reading owner. A second
  // scrollTop writer races that ResizeObserver and looks like reader input,
  // causing either a second tail correction or an accidental loss of following.

  let rafId = 0;
  let finished = false;
  let startAt: number | undefined;
  let railProgress = tx.railProgress;
  const paintRail = (progress: number) => {
    railProgress = progress;
    drawRail?.(progress);
  };
  let stopCanvas = () => {};
  let stopReduced = () => {};

  const capture = (): ExtractedSlot => {
    const midPieces: StagePiece[] = [];
    for (const g of groups) {
      if (g.kind === 'cross-out' && g.curOpacity < 0.5) continue;
      if (g.kind === 'cross-in' && g.curOpacity <= 0.5) continue;
      const effectiveOpacity = g.kind === 'cross-out' || g.kind === 'cross-in' ? 1 : g.curOpacity;
      if (effectiveOpacity <= 0.02) continue;
      for (const m of g.members) {
        const x = m.baseX + g.curX;
        const y = m.baseY + g.curY;
        midPieces.push({
          ...m.basePiece,
          x,
          y,
          blockTop: Math.max(0, m.basePiece.blockTop + g.curY),
          opacity: effectiveOpacity,
        });
      }
    }
    midPieces.sort((a, b) => (Math.abs(a.y - b.y) > 4 ? a.y - b.y : a.x - b.x));
    const midGalleries: GallerySnapshot[] = movingGalleries.map(gal => ({
      el: gal.el,
      key: gal.key,
      x: gal.curX,
      y: gal.curY,
    }));
    return { pieces: midPieces, galleries: midGalleries };
  };

  const cleanup = () => {
    if (finished) return;
    finished = true;
    if (rafId) view.cancelAnimationFrame(rafId);
    stopCanvas();
    stopReduced();
    view.removeEventListener('resize', finish);
    activeMotion.delete(slot);
    restoreSlot();
    for (const [el, styles] of targetStyles) {
      Object.assign(el.style, styles);
    }
    stage.remove();
  };

  activeMotion.set(slot, {
    capture,
    cancel: cleanup,
    bindRail: (draw: (progress: number) => void) => { drawRail = draw; draw(railProgress); },
  });
  paintRail(tx.railProgress);

  const step = (now: number) => {
    if (finished || !slot.isConnected) {
      cleanup();
      return;
    }
    startAt ??= now;
    const raw = Math.max(0, Math.min(1, (now - startAt) / DUR));
    const p = easeTextFold(raw);
    slot.style.width = `${w0 + (w1 - w0) * p}px`;
    slot.style.height = `${h0 + dh * p}px`;
    applyFrameAt(raw, p);
    paintRail(tx.railProgress + (Number(expanded) - tx.railProgress) * p);
    if (raw >= 1) {
      cleanup();
      paintRail(Number(expanded));
      return;
    }
    rafId = view.requestAnimationFrame(step);
  };
  const finish = () => {
    startAt ??= 0;
    step(startAt + DUR);
  };
  stopCanvas = nativeMotionPolicy.onCanvas(doc, finish);
  const preference = view.matchMedia?.('(prefers-reduced-motion: reduce)');
  const onPreference = () => { if (preference?.matches) finish(); };
  preference?.addEventListener?.('change', onPreference);
  stopReduced = () => preference?.removeEventListener?.('change', onPreference);
  view.addEventListener('resize', finish);
  rafId = view.requestAnimationFrame(step);
}


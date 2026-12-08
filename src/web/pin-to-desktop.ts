import { NOTE_FILE_MAX_BYTES } from '@dsh-workbench/runtime/internal';
import type { JsonValue } from '../core/types';
import { assistantUserText } from '../home-notebook-user-projection';
import { briefReply } from '../reply-fold';
import type { RpcInput, RpcOutput } from './api';

function cleanPinnedMessageText(raw: string): string {
  const projected = assistantUserText(raw, true).trim();
  if (projected) return briefReply(projected).trim();
  const answerMatch = /^[ \t]*<worka:answer>[ \t]*\r?\n?/m.exec(raw);
  if (answerMatch) {
    const tail = assistantUserText(raw.slice(answerMatch.index + answerMatch[0].length), true).trim();
    if (tail) return briefReply(tail).trim();
  }
  return briefReply(raw).trim();
}
import { ui } from './ui-copy';
import { DEFAULT_COMPACT_HEIGHT, DEFAULT_COMPACT_WIDTH } from '../widget-layout';

export type PinImageInput =
  | { readonly file: File | Blob; readonly name?: string; readonly alt?: string }
  | { readonly src: string; readonly name?: string; readonly alt?: string };

export type PinSourceInput = {
  readonly sessionId?: string;
  readonly messageId?: string;
  readonly role?: 'assistant' | 'user' | 'notice';
  readonly label?: string;
};

export type PinOriginRect = {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
};

export type PinToDesktopRequest = {
  readonly kind: 'image' | 'message';
  readonly title?: string;
  readonly text?: string;
  readonly caption?: string;
  readonly images?: readonly PinImageInput[];
  readonly source?: PinSourceInput;
  readonly originRect?: PinOriginRect;
};

export type PinToDesktopResult = {
  readonly noteId: string;
  readonly name: string;
  readonly kind: 'image' | 'message';
  readonly snippet?: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
};

export type PinRpc = <M extends 'skill.instantiate' | 'note.files.put' | 'call' | 'note.updateLayout'>(
  method: M,
  input: RpcInput<M>,
) => Promise<RpcOutput<M>>;

const SUPPORTED_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/avif',
  'image/bmp',
]);

const MIME_TO_EXT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/avif': 'avif',
  'image/bmp': 'bmp',
};

const EXT_TO_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  avif: 'image/avif',
  bmp: 'image/bmp',
};

export const PINNED_CARD_SKILL_ID = 'template:pinned-card';

export function bytesToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

function sanitizeFilename(raw: string | undefined, mime: string, index: number): string {
  const cleaned = (raw ?? '')
    .replace(/[\\/\u0000-\u001f\u007f]+/g, ' ')
    .trim()
    .slice(0, 180);
  const ext = MIME_TO_EXT[mime] ?? 'png';
  if (!cleaned || cleaned === '.' || cleaned === '..') return `pinned-image-${index + 1}.${ext}`;
  return /\.[a-z0-9]{2,5}$/i.test(cleaned) ? cleaned : `${cleaned}.${ext}`;
}

function stripFilenameExtension(name: string): string {
  return name.replace(/\.[a-z0-9]{2,5}$/i, '').trim();
}

function stripMarkdownLine(line: string): string {
  return line
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^[ \t]{0,3}#{1,6}[ \t]+/, '')
    .replace(/^[ \t]{0,3}>[ \t]?/, '')
    .replace(/^[ \t]*[-*+][ \t]+/, '')
    .replace(/^[ \t]*\d+\.[ \t]+/, '')
    .replace(/(\*\*|__|~~|`)/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function truncateChars(value: string, max: number): string {
  const chars = Array.from(value.trim());
  if (chars.length <= max) return chars.join('');
  return `${chars.slice(0, max - 1).join('').trimEnd()}…`;
}

export function derivePinnedCardTitle(request: PinToDesktopRequest, fallback?: string): string {
  if (request.title?.trim()) return truncateChars(request.title, 36);
  if (request.kind === 'image') {
    const lead = request.images?.[0];
    const fromCaption = request.caption?.trim();
    const fromAlt = lead?.alt?.trim();
    const fromName = lead?.name ? stripFilenameExtension(lead.name) : undefined;
    const candidate = fromCaption || fromAlt || fromName;
    if (candidate) return truncateChars(candidate, 32);
    return fallback ?? ui('固定图片');
  }
  const sanitized = cleanPinnedMessageText(request.text ?? '');
  const lines = sanitized.replace(/\r\n?/g, '\n').split('\n');
  for (const raw of lines) {
    const cleaned = stripMarkdownLine(raw);
    if (cleaned) return truncateChars(cleaned, 28);
  }
  if (request.caption?.trim()) return truncateChars(request.caption, 28);
  return fallback ?? ui('固定消息');
}

export function computeImageCardSize(width: number, height: number): { width: number; height: number } {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return { width: DEFAULT_COMPACT_WIDTH, height: DEFAULT_COMPACT_HEIGHT };
  }
  const ratio = width / height;
  if (ratio >= 1.15) {
    const w = 300;
    const h = Math.max(160, Math.min(260, Math.round(w / ratio)));
    return { width: w, height: h };
  }
  if (ratio <= 0.85) {
    const h = 300;
    const w = Math.max(200, Math.min(280, Math.round(h * ratio)));
    return { width: w, height: h };
  }
  return { width: 240, height: 240 };
}

function inferImageMime(blobType: string | undefined, name: string | undefined, src: string | undefined): string | undefined {
  const normalized = blobType?.split(';')[0]?.trim().toLowerCase();
  if (normalized && SUPPORTED_IMAGE_MIMES.has(normalized)) return normalized;
  for (const candidate of [name, src]) {
    if (!candidate) continue;
    const dataMatch = /^data:(image\/[a-z0-9.+-]+)[;,]/i.exec(candidate);
    if (dataMatch && SUPPORTED_IMAGE_MIMES.has(dataMatch[1]!.toLowerCase())) return dataMatch[1]!.toLowerCase();
    const cleanPath = candidate.split(/[?#]/)[0] ?? '';
    const ext = /\.([a-z0-9]{2,5})$/i.exec(cleanPath)?.[1]?.toLowerCase();
    if (ext && EXT_TO_MIME[ext]) return EXT_TO_MIME[ext];
  }
  return undefined;
}

async function measureBlobImage(blob: Blob): Promise<{ width: number; height: number } | undefined> {
  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(blob);
      const result = bitmap.width > 0 && bitmap.height > 0 ? { width: bitmap.width, height: bitmap.height } : undefined;
      bitmap.close();
      return result;
    } catch {
      // Fall back to HTMLImageElement below.
    }
  }
  if (typeof Image === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return undefined;
  return new Promise(resolve => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img.naturalWidth > 0 && img.naturalHeight > 0 ? { width: img.naturalWidth, height: img.naturalHeight } : undefined);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      resolve(undefined);
    };
    img.src = url;
  });
}

async function decodeDataUrl(src: string): Promise<Blob> {
  const match = /^data:([^;,]+)?(?:;(base64))?,([\s\S]*)$/i.exec(src);
  if (!match) throw new Error(ui('无法读取该图片'));
  const mime = match[1]?.trim().toLowerCase() || 'image/png';
  const isBase64 = Boolean(match[2]);
  const raw = match[3] ?? '';
  if (isBase64) {
    const binary = atob(raw.replace(/\s+/g, ''));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return new Blob([bytes], { type: mime });
  }
  return new Blob([decodeURIComponent(raw)], { type: mime });
}

type ResolvedPinImage = {
  readonly name: string;
  readonly mime: string;
  readonly bytes: Uint8Array;
  readonly width?: number;
  readonly height?: number;
  readonly alt?: string;
};

async function resolveImageInput(input: PinImageInput, index: number): Promise<ResolvedPinImage> {
  let blob: Blob;
  let inferredName = input.name;
  let srcHint: string | undefined;

  if ('file' in input) {
    blob = input.file;
    if (!inferredName && input.file instanceof File && input.file.name) inferredName = input.file.name;
  } else {
    srcHint = input.src;
    if (input.src.startsWith('data:')) {
      blob = await decodeDataUrl(input.src);
    } else {
      const response = await fetch(input.src);
      if (!response.ok) throw new Error(ui('无法读取该图片'));
      blob = await response.blob();
    }
  }

  if (!blob.size) throw new Error(ui('图片内容为空'));
  if (blob.size > NOTE_FILE_MAX_BYTES) throw new Error(ui('图片超过 20 MiB，无法固定到桌面'));

  const mime = inferImageMime(blob.type, inferredName, srcHint) ?? 'image/png';
  if (!SUPPORTED_IMAGE_MIMES.has(mime)) throw new Error(ui('仅支持 PNG、JPEG、WebP、GIF、AVIF 或 BMP 图片'));

  const [buffer, dimensions] = await Promise.all([blob.arrayBuffer(), measureBlobImage(blob)]);
  const bytes = new Uint8Array(buffer);
  const alt = input.alt?.trim();
  return {
    name: sanitizeFilename(inferredName ?? alt, mime, index),
    mime,
    bytes,
    ...(dimensions ? { width: dimensions.width, height: dimensions.height } : {}),
    ...(alt ? { alt: alt.slice(0, 500) } : {}),
  };
}

export function isSupportedImageFile(file: File | Blob): boolean {
  const type = file.type?.split(';')[0]?.trim().toLowerCase();
  if (type && SUPPORTED_IMAGE_MIMES.has(type)) return true;
  if (file instanceof File && file.name) {
    const ext = /\.([a-z0-9]{2,5})$/i.exec(file.name)?.[1]?.toLowerCase();
    return Boolean(ext && EXT_TO_MIME[ext]);
  }
  return false;
}

export async function pinToDesktop({
  rpc,
  desktopId,
  locale,
  viewport,
  request,
}: {
  rpc: PinRpc;
  desktopId: string;
  locale?: string;
  viewport?: { x: number; y: number; width: number; height: number };
  request: PinToDesktopRequest;
}): Promise<PinToDesktopResult> {
  const rawImages = (request.images ?? []).slice(0, 12);
  const resolvedImages = await Promise.all(rawImages.map((item, idx) => resolveImageInput(item, idx)));
  const cleanedText = request.text ? cleanPinnedMessageText(request.text) : '';
  const text = cleanedText ? cleanedText.slice(0, 100_000) : undefined;
  const caption = request.caption?.trim() ? request.caption.slice(0, 1000) : undefined;

  if (!text && resolvedImages.length === 0) {
    throw new Error(ui('没有可固定的图片或消息内容'));
  }

  const kind: 'image' | 'message' = request.kind === 'image' && resolvedImages.length > 0
    ? 'image'
    : !text && resolvedImages.length > 0
      ? 'image'
      : 'message';

  const pinnedAt = Date.now();
  const title = derivePinnedCardTitle({ ...request, kind, text, caption });
  const source = request.source
    ? {
        ...(request.source.sessionId ? { sessionId: request.source.sessionId } : {}),
        ...(request.source.messageId ? { messageId: request.source.messageId } : {}),
        ...(request.source.role ? { role: request.source.role } : {}),
        ...(request.source.label ? { label: request.source.label.slice(0, 200) } : {}),
        pinnedAt,
      }
    : undefined;

  const requestId = `pin:${crypto.randomUUID()}`;

  if (resolvedImages.length === 0) {
    const initialDoc: Record<string, JsonValue> = {
      kind: 'message',
      ...(text ? { text } : {}),
      ...(caption ? { caption } : {}),
      ...(source ? { source } : {}),
      updatedAt: pinnedAt,
    };
    const instantiated = await rpc('skill.instantiate', {
      skillId: PINNED_CARD_SKILL_ID,
      desktopId,
      name: title,
      ...(locale ? { locale } : {}),
      ...(viewport ? { viewport } : {}),
      requestId,
      initialDocuments: [{ collection: 'card', id: 'main', value: initialDoc }],
    });
    if (!instantiated.activation.ok) {
      throw new Error(instantiated.activation.error ?? ui('固定到桌面失败'));
    }
    const note = instantiated.note;
    return {
      noteId: note.id,
      name: note.title,
      kind: 'message',
      ...(text ? { snippet: truncateChars(stripMarkdownLine(text.replace(/\s+/g, ' ')), 160) } : {}),
      x: note.x,
      y: note.y,
      width: note.width ?? DEFAULT_COMPACT_WIDTH,
      height: note.height ?? DEFAULT_COMPACT_HEIGHT,
    };
  }

  const instantiated = await rpc('skill.instantiate', {
    skillId: PINNED_CARD_SKILL_ID,
    desktopId,
    name: title,
    ...(locale ? { locale } : {}),
    ...(viewport ? { viewport } : {}),
    requestId,
  });
  if (!instantiated.activation.ok) {
    throw new Error(instantiated.activation.error ?? ui('固定到桌面失败'));
  }

  const note = instantiated.note;
  const uploaded = [];
  for (let i = 0; i < resolvedImages.length; i++) {
    const image = resolvedImages[i]!;
    const info = await rpc('note.files.put', {
      noteId: note.id,
      input: {
        name: image.name,
        mime: image.mime,
        requestId: `${requestId}:img:${i}`,
        base64: bytesToBase64(image.bytes),
      },
    });
    uploaded.push({
      ...info,
      ...(image.width ? { width: image.width } : {}),
      ...(image.height ? { height: image.height } : {}),
      ...(image.alt ? { alt: image.alt } : {}),
    });
  }

  await rpc('call', {
    noteId: note.id,
    kind: 'action',
    name: 'setCard',
    input: {
      kind,
      ...(text ? { text } : {}),
      ...(caption ? { caption } : {}),
      images: uploaded,
      ...(source ? { source } : {}),
    },
    requestId: `${requestId}:card`,
  });

  let width = note.width ?? DEFAULT_COMPACT_WIDTH;
  let height = note.height ?? DEFAULT_COMPACT_HEIGHT;
  if (kind === 'image' && resolvedImages[0]?.width && resolvedImages[0]?.height) {
    const sized = computeImageCardSize(resolvedImages[0].width, resolvedImages[0].height);
    if (sized.width !== width || sized.height !== height) {
      try {
        await rpc('note.updateLayout', { noteId: note.id, width: sized.width, height: sized.height });
        width = sized.width;
        height = sized.height;
      } catch {
        // Retain default layout if resize fails.
      }
    }
  }

  return {
    noteId: note.id,
    name: note.title,
    kind,
    ...(text ? { snippet: truncateChars(stripMarkdownLine(text.replace(/\s+/g, ' ')), 160) } : {}),
    x: note.x,
    y: note.y,
    width,
    height,
  };
}

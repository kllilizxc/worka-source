import { randomBytes } from 'node:crypto';
import { promisify } from 'node:util';
import { constants, deflateRaw, deflateRawSync, inflateRaw, inflateRawSync } from 'node:zlib';

const deflate = promisify(deflateRaw), inflate = promisify(inflateRaw);
const FLUSH = { finishFlush: constants.Z_SYNC_FLUSH };
const TAIL = Buffer.from([0x00, 0x00, 0xff, 0xff]);

export const PERMESSAGE_DEFLATE_HEADER = 'permessage-deflate; server_no_context_takeover; client_no_context_takeover';

export function clientOffersPermessageDeflate(header: string | string[] | undefined): boolean {
  const raw = Array.isArray(header) ? header.join(', ') : header;
  return raw?.split(',').some(offer => {
    const [extension, ...params] = offer.split(';').map(part => part.trim()).filter(Boolean);
    return extension?.toLowerCase() === 'permessage-deflate' && params.every(param => {
      const [nameRaw, valueRaw] = param.split('=');
      const name = nameRaw?.trim().toLowerCase();
      const value = valueRaw?.trim().replace(/^"|"$/g, '');
      switch (name) {
        case 'client_no_context_takeover': case 'server_no_context_takeover': return true;
        case 'client_max_window_bits': return value === undefined || /^\d+$/.test(value) && Number(value) >= 8 && Number(value) <= 15;
        case 'server_max_window_bits': return value === undefined || value === '15';
        default: return false;
      }
    });
  }) ?? false;
}

export class WebSocketFrameError extends Error {
  constructor(readonly closeCode: 1002 | 1009) {
    super(closeCode === 1002 ? 'Invalid WebSocket frame flags' : 'WebSocket frame exceeds limit');
  }
}

function applyMask(payload: Buffer, mask: Buffer, output: Buffer, offset = 0) {
  for (let index = 0; index < payload.length; index++) output[offset + index] = payload[index]! ^ mask[index & 3]!;
}

export function tryReadFrame(buffer: Buffer, maxBytes: number, masked: boolean, deflate: boolean) {
  if (buffer.length < 2) return null;
  const first = buffer[0]!, second = buffer[1]!;
  const fin = (first & 0x80) !== 0, rsv1 = (first & 0x40) !== 0, opcode = first & 0x0f;
  if ((first & 0x30) !== 0 || rsv1 && !deflate || Boolean(second & 0x80) !== masked) throw new WebSocketFrameError(1002);
  let length = second & 0x7f, offset = 2;
  if (length === 126) {
    if (buffer.length < 4) return null;
    length = buffer.readUInt16BE(2); offset = 4;
  } else if (length === 127) {
    if (buffer.length < 10) return null;
    const large = buffer.readBigUInt64BE(2);
    if (large > BigInt(maxBytes)) throw new WebSocketFrameError(1009);
    length = Number(large); offset = 10;
  }
  if (length > maxBytes) throw new WebSocketFrameError(1009);
  const totalLength = offset + (masked ? 4 : 0) + length;
  if (buffer.length < totalLength) return null;
  const rawFrame = buffer.subarray(0, totalLength);
  let payload = buffer.subarray(totalLength - length, totalLength);
  if (masked && length) {
    const unmasked = Buffer.allocUnsafe(length);
    applyMask(payload, buffer.subarray(offset, offset + 4), unmasked);
    payload = unmasked;
  }
  return { fin, rsv1, opcode, payload, rawFrame, totalLength };
}

type FrameFlags = { opcode: number; rsv1: boolean; masked: boolean };

export function encodeFrameHeader({ opcode, rsv1, masked }: FrameFlags, length: number): Buffer {
  const header = Buffer.allocUnsafe(length < 126 ? 2 : length < 65536 ? 4 : 10);
  header[0] = 0x80 | (rsv1 ? 0x40 : 0) | opcode;
  const maskBit = masked ? 0x80 : 0;
  if (length < 126) header[1] = maskBit | length;
  else if (length < 65536) { header[1] = maskBit | 126; header.writeUInt16BE(length, 2); }
  else { header[1] = maskBit | 127; header.writeBigUInt64BE(BigInt(length), 2); }
  return header;
}

export function encodeFrame(options: FrameFlags & { payload: Buffer }): Buffer {
  const { payload, masked } = options;
  const header = encodeFrameHeader(options, payload.length);
  if (!masked) return Buffer.concat([header, payload]);
  const frame = Buffer.allocUnsafe(header.length + 4 + payload.length), mask = randomBytes(4);
  header.copy(frame);
  mask.copy(frame, header.length);
  applyMask(payload, mask, frame, header.length + 4);
  return frame;
}

function stripTail(payload: Buffer) {
  return payload.subarray(-TAIL.length).equals(TAIL) ? payload.subarray(0, -TAIL.length) : payload;
}

export function compressPayload(payload: Buffer) {
  return deflate(payload, FLUSH).then(stripTail);
}

export function compressPayloadSync(payload: Buffer) {
  return stripTail(deflateRawSync(payload, { ...FLUSH, level: constants.Z_BEST_SPEED }));
}

function inflateInput(payload: Buffer, maxBytes: number): [Buffer, typeof FLUSH & { maxOutputLength: number }] {
  return [Buffer.concat([payload, TAIL]), { ...FLUSH, maxOutputLength: maxBytes }];
}

export function decompressPayload(payload: Buffer, maxBytes: number) {
  return inflate(...inflateInput(payload, maxBytes));
}

export function decompressPayloadSync(payload: Buffer, maxBytes: number) {
  return inflateRawSync(...inflateInput(payload, maxBytes));
}

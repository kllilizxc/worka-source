import type { Duplex } from 'node:stream';
import { compressPayload, decompressPayload, encodeFrame, tryReadFrame } from '../websocket-frames';

const MAX_WS_PAYLOAD_BYTES = 64 * 1024 * 1024;
const MIN_COMPRESS_BYTES = 256;

function writeSocket(target: Duplex, chunk: Buffer): Promise<void> {
  if (target.destroyed || !target.writable) return Promise.resolve();
  if (target.write(chunk)) return Promise.resolve();
  return new Promise(resolve => {
    const done = () => {
      target.off('drain', done);
      target.off('close', done);
      target.off('error', done);
      resolve();
    };
    target.once('drain', done);
    target.once('close', done);
    target.once('error', done);
  });
}

/**
 * Bridges a compressed browser WebSocket (`permessage-deflate`, no_context_takeover)
 * and a plain uncompressed loopback upstream WebSocket.
 */
export function pipePermessageDeflateWebSocket(
  clientSocket: Duplex,
  upstreamSocket: Duplex,
  initialClientHead?: Buffer,
  initialUpstreamHead?: Buffer,
): void {
  const failBoth = () => {
    clientSocket.destroy();
    upstreamSocket.destroy();
  };
  const pauseWhileWriting = (source: Duplex, target: Duplex, pending: Promise<void>) => {
    // Keep the next socket chunk in the readable buffer while this one is
    // being transformed or waiting for the destination's drain.
    source.pause();
    void pending.then(() => {
      if (!source.destroyed && target.writable) source.resume();
    }, failBoth);
  };

  // Upstream (plain, unmasked) -> Client (permessage-deflate, unmasked)
  let upBuf: Buffer = Buffer.alloc(0);
  let upInFragment = false;
  let upChain = Promise.resolve();
  const onUpstreamData = (chunk: Buffer) => {
    const previous = upChain;
    upBuf = upBuf.length === 0 ? chunk : Buffer.concat([upBuf, chunk]);
    try {
      while (true) {
        const frame = tryReadFrame(upBuf, MAX_WS_PAYLOAD_BYTES, false, false);
        if (!frame) break;
        const rawCopy = Buffer.from(frame.rawFrame);
        const payloadCopy = Buffer.from(frame.payload);
        upBuf = upBuf.subarray(frame.totalLength);
        const isControl = (frame.opcode & 0x08) !== 0;
        if (isControl) {
          upChain = upChain.then(() => writeSocket(clientSocket, rawCopy));
          continue;
        }
        const canCompressSingle =
          !upInFragment &&
          frame.fin &&
          (frame.opcode === 0x01 || frame.opcode === 0x02) &&
          payloadCopy.length >= MIN_COMPRESS_BYTES;
        if (!frame.fin) upInFragment = true;
        else if (frame.opcode === 0x00 || upInFragment) upInFragment = false;

        if (canCompressSingle) {
          const opcode = frame.opcode;
          upChain = upChain.then(async () => {
            const compressed = await compressPayload(payloadCopy);
            if (compressed.length < payloadCopy.length) {
              await writeSocket(
                clientSocket,
                encodeFrame({ rsv1: true, opcode, masked: false, payload: compressed }),
              );
            } else {
              await writeSocket(clientSocket, rawCopy);
            }
          });
        } else {
          upChain = upChain.then(() => writeSocket(clientSocket, rawCopy));
        }
      }
    } catch {
      failBoth();
    } finally {
      if (upChain !== previous) pauseWhileWriting(upstreamSocket, clientSocket, upChain);
    }
  };

  // Client (permessage-deflate, masked) -> Upstream (plain, masked)
  let downBuf: Buffer = Buffer.alloc(0);
  let downCompressedOp: number | null = null;
  let downChunks: Buffer[] = [];
  let downBytes = 0;
  let downChain = Promise.resolve();
  const onClientData = (chunk: Buffer) => {
    const previous = downChain;
    downBuf = downBuf.length === 0 ? chunk : Buffer.concat([downBuf, chunk]);
    try {
      while (true) {
        const frame = tryReadFrame(downBuf, MAX_WS_PAYLOAD_BYTES, true, true);
        if (!frame) break;
        const rawCopy = Buffer.from(frame.rawFrame);
        const payloadCopy = Buffer.from(frame.payload);
        downBuf = downBuf.subarray(frame.totalLength);
        const isControl = (frame.opcode & 0x08) !== 0;
        if (isControl) {
          if (frame.rsv1) { failBoth(); return; }
          downChain = downChain.then(() => writeSocket(upstreamSocket, rawCopy));
          continue;
        }
        if (downCompressedOp !== null) {
          if (frame.opcode !== 0x00 || frame.rsv1) { failBoth(); return; }
          downBytes += payloadCopy.length;
          if (downBytes > MAX_WS_PAYLOAD_BYTES) { failBoth(); return; }
          downChunks.push(payloadCopy);
          if (frame.fin) {
            const joined = Buffer.concat(downChunks);
            const opcode = downCompressedOp;
            downChunks = [];
            downBytes = 0;
            downCompressedOp = null;
            downChain = downChain.then(async () => {
              const inflated = await decompressPayload(joined, MAX_WS_PAYLOAD_BYTES);
              await writeSocket(
                upstreamSocket,
                encodeFrame({ rsv1: false, opcode, masked: true, payload: inflated }),
              );
            });
          }
          continue;
        }
        if (frame.rsv1) {
          if (frame.opcode !== 0x01 && frame.opcode !== 0x02) { failBoth(); return; }
          if (frame.fin) {
            const opcode = frame.opcode;
            downChain = downChain.then(async () => {
              const inflated = await decompressPayload(payloadCopy, MAX_WS_PAYLOAD_BYTES);
              await writeSocket(
                upstreamSocket,
                encodeFrame({ rsv1: false, opcode, masked: true, payload: inflated }),
              );
            });
          } else {
            downCompressedOp = frame.opcode;
            downChunks = [payloadCopy];
            downBytes = payloadCopy.length;
          }
        } else {
          downChain = downChain.then(() => writeSocket(upstreamSocket, rawCopy));
        }
      }
    } catch {
      failBoth();
    } finally {
      if (downChain !== previous) pauseWhileWriting(clientSocket, upstreamSocket, downChain);
    }
  };

  if (initialUpstreamHead?.length) onUpstreamData(initialUpstreamHead);
  if (initialClientHead?.length) onClientData(initialClientHead);
  upstreamSocket.on('data', onUpstreamData);
  clientSocket.on('data', onClientData);
  upstreamSocket.once('end', () => { void upChain.then(() => clientSocket.end(), failBoth); });
  clientSocket.once('end', () => { void downChain.then(() => upstreamSocket.end(), failBoth); });
}

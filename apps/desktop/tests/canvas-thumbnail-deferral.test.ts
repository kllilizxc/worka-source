import { expect, jest, test } from 'bun:test';

test.each(['flight', 'transition', 'arrival', 'arrival-ended', 'wash'] as const)(
  'thumbnail readback waits for %s and resumes after it ends', async kind => {
    const previousSelf = (globalThis as any).self, previousOffscreen = globalThis.OffscreenCanvas, previousImageData = globalThis.ImageData;
    const sent: any[] = []; let reads = 0;
    try {
      jest.useFakeTimers();
      const gl = new Proxy({} as Record<string, any>, { get(_target, name: string) {
        if (name === 'getShaderParameter' || name === 'getProgramParameter') return () => true;
        if (name === 'getParameter') return () => 4096;
        if (name === 'readPixels') return () => { reads++; };
        if (name.startsWith('create')) return () => ({});
        if (/^[A-Z0-9_]+$/.test(name)) return 1;
        return () => {};
      } });
      let frame: (() => void) | undefined;
      const worker = { postMessage(message: unknown) { sent.push(message); }, requestAnimationFrame(callback: () => void) { frame = callback; return 1; }, onmessage: undefined as any };
      (globalThis as any).self = worker;
      (globalThis as any).OffscreenCanvas = class { getContext() { return { putImageData() {} }; } async convertToBlob() { return new Blob(['card']); } };
      (globalThis as any).ImageData = class { constructor(_pixels: Uint8ClampedArray, _w: number, _h: number) {} };
      await import(`../../../src/web/desktop/canvas/presenter.worker.ts?thumbnail-${kind}`);
      const send = (data: unknown) => worker.onmessage({ data });
      const rect = { x: 0, y: 0, width: 40, height: 40 };
      send({ kind: 'init', canvas: { getContext: () => gl }, viewport: { width: 100, height: 100, dpr: 1 }, theme: { surface: [1,1,1,1], grid: [0,0,0,1], cardRadius: 16, lines: {}, ring: {} }, camera: { x: 0, y: 0, scale: 1 }, reducedMotion: false });
      send({ kind: 'surface', id: 'note', role: 'card', rect, content: { x: 0, y: 0, width: 40, height: 40 }, image: { width: 40, height: 40 } });
      if (kind === 'flight' || kind === 'transition') {
        send({ kind: 'chat-flight-prepare', id: 'motion' });
        if (kind === 'flight') send({ kind: 'chat-flight', id: 'motion', segment: 0, from: { x: 0, y: 0 }, to: rect });
        else send({ kind: 'chat-transition', id: 'motion', duration: 500 });
      } else if (kind === 'arrival' || kind === 'arrival-ended') {
        send({ kind: 'surface', id: 'motion', role: 'chat-arrival-plane', rect, image: { width: 40, height: 40 } });
        send({ kind: 'surface', id: 'motion', role: 'chat-arrival-content', rect, image: { width: 40, height: 40 } });
        send({ kind: 'chat-arrival', id: 'motion', rect, circle: { x: 0, y: 0, width: 10, height: 10 }, label: { x: 10, y: 0, width: 30, height: 10 }, elapsed: kind === 'arrival-ended' ? 1000 : 0 });
        if (kind === 'arrival-ended') { frame!(); expect(sent.some(message => message.kind === 'chat-arrival-end')).toBe(true); }
      } else {
        send({ kind: 'surface', id: 'conversation', role: 'chat', rect, image: { width: 40, height: 40 }, chatWash: { kind: 'start', id: 'motion', rect, center: { x: 0, y: 0 }, radius: 10, from: [0,0,0,1], to: [1,1,1,1], duration: 280 } });
      }
      jest.advanceTimersByTime(1500);
      expect(reads).toBe(0);
      if (kind === 'flight' || kind === 'transition') send({ kind: 'chat-flight-end', id: 'motion' });
      else send({ kind: kind === 'arrival' || kind === 'arrival-ended' ? 'chat-arrival-cancel' : 'chat-wash-cancel', id: 'motion' });
      jest.advanceTimersByTime(1500);
      await Promise.resolve();
      expect(reads).toBe(1);
      expect(sent.some(message => message.kind === 'card-snapshot' && message.noteId === 'note')).toBe(true);
    } finally {
      jest.useRealTimers(); (globalThis as any).self = previousSelf;
      globalThis.OffscreenCanvas = previousOffscreen; globalThis.ImageData = previousImageData;
    }
  },
);

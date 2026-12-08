import { expect, jest, test } from 'bun:test';

for (const scenario of ['frame', 'interrupt', 'resize', 'failed-upload', 'staging-cancel', 'dispose'] as const) test(`chat replacement retains its last displayed texture until ${scenario}`, async () => {
  const previousSelf = (globalThis as any).self, uploads: any[] = [], deleted: any[] = [], sent: any[] = [];
  let bound: any, reject = false, nextId = 0;
  try {
    jest.useFakeTimers();
    const gl = new Proxy({} as Record<string, any>, { get(_target, name: string) {
      if (name === 'getShaderParameter' || name === 'getProgramParameter') return () => true;
      if (name === 'getParameter') return () => 4096;
      if (name === 'createTexture') return () => ({ id: ++nextId });
      if (name === 'bindTexture') return (_target: number, texture: any) => { bound = texture; };
      if (name === 'texElementImage2D') return () => { if (reject) throw Error('upload failed'); uploads.push(bound); };
      if (name === 'deleteTexture') return (texture: any) => { deleted.push(texture); };
      if (name.startsWith('create')) return () => ({});
      if (/^[A-Z0-9_]+$/.test(name)) return 1;
      return () => {};
    } });
    let frame: (() => void) | undefined;
    const worker = { postMessage(message: unknown) { sent.push(message); }, requestAnimationFrame(callback: () => void) { frame = callback; return 1; }, onmessage: undefined as any };
    (globalThis as any).self = worker;
    await import(`../../../src/web/desktop/canvas/presenter.worker.ts?texture-${scenario}`);
    const send = (data: unknown) => worker.onmessage({ data });
    const rect = { x: 0, y: 0, width: 100, height: 100 };
    const surface = (owner?: string, width = 100) => ({ kind: 'surface', id: 'conversation', role: 'chat', flightId: owner, flightPrevious: true, rect: { ...rect, width }, image: { width, height: 100 } });
    send({ kind: 'init', canvas: { getContext: () => gl }, viewport: { width: 100, height: 100, dpr: 1 }, theme: { surface: [1,1,1,1], grid: [0,0,0,1], cardRadius: 16, lines: {}, ring: {} }, camera: { x: 0, y: 0, scale: 1 }, reducedMotion: false });
    send(surface()); const outgoing = uploads.at(-1); send({ kind: 'chat-flight-prepare', id: 'next' }); send(surface('next'));
    const incoming = uploads.at(-1);
    send({ kind: 'chat-transition', id: 'next', duration: 500 });
    jest.advanceTimersByTime(150); frame!();
    if (scenario === 'failed-upload') {
      reject = true; send(surface('next')); reject = false;
      expect(deleted.filter(texture => texture === incoming)).toHaveLength(0);
      expect(sent.some(message => message.kind === 'error')).toBe(true);
      send(surface('next')); expect(uploads.at(-1)).not.toBe(incoming);
    } else if (scenario === 'staging-cancel') {
      send({ kind: 'chat-flight-prepare', id: 'abandoned' }); send(surface('abandoned'));
      const staged = uploads.at(-1); send({ kind: 'chat-flight-end', id: 'abandoned' });
      expect(deleted.filter(texture => texture === staged)).toHaveLength(1);
      expect(deleted.filter(texture => texture === incoming)).toHaveLength(0);
      send(surface('next')); expect(uploads.at(-1)).not.toBe(incoming);
    } else { send(surface('next')); expect(uploads.at(-1)).not.toBe(incoming); }
    const replacement = uploads.at(-1);
    expect(deleted.filter(texture => texture === incoming)).toHaveLength(0);
    if (scenario === 'interrupt') send({ kind: 'chat-flight-end', id: 'next', replacing: true });
    else if (scenario === 'resize') { send({ kind: 'viewport', viewport: { width: 120, height: 100, dpr: 1 } }); frame!(); }
    else if (scenario === 'dispose') send({ kind: 'surface-clear', id: 'conversation', role: 'chat' });
    else frame!();
    expect(deleted.filter(texture => texture === incoming)).toHaveLength(1);
    frame?.();
    expect(deleted.filter(texture => texture === incoming)).toHaveLength(1);
    send({ kind: 'surface-clear', id: 'conversation', role: 'chat' });
    send({ kind: 'chat-flight-end', id: 'next' });
    expect(deleted.filter(texture => texture === outgoing)).toHaveLength(1);
    expect(deleted.filter(texture => texture === replacement)).toHaveLength(1);
  } finally { jest.useRealTimers(); (globalThis as any).self = previousSelf; }
});

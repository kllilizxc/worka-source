import { expect, jest, test } from 'bun:test';

test('a parked chat skips backdrop work and refreshes it when the changed scene becomes visible', async () => {
  const previousSelf = (globalThis as any).self;
  const sent: any[] = [];
  try {
    jest.useFakeTimers();
    const gl = new Proxy({} as Record<string, any>, { get(_target, name: string) {
      if (name === 'getShaderParameter' || name === 'getProgramParameter') return () => true;
      if (name === 'getParameter') return () => 4096;
      if (name.startsWith('create')) return () => ({});
      if (/^[A-Z0-9_]+$/.test(name)) return 1;
      return () => {};
    } });
    let frame: (() => void) | undefined;
    const worker = { postMessage(message: unknown) { sent.push(message); }, requestAnimationFrame(callback: () => void) { frame = callback; return 1; }, onmessage: undefined as any };
    (globalThis as any).self = worker;
    const module = '../../../src/web/desktop/canvas/presenter.worker.ts?parked-backdrop';
    await import(module);
    const send = (data: unknown) => worker.onmessage({ data });
    const snapshot = () => { send({ kind: 'snapshot' }); return sent.at(-1).state.events as Array<{ kind: string; detail?: string }>; };
    const scene = (x: number) => ({ kind: 'scene', notes: [{ id: 'note', x, y: 0, width: 40, height: 40, order: 0 }], groups: [], bubbles: [], relations: [], drawMode: false });
    send({ kind: 'init', canvas: { getContext: () => gl }, viewport: { width: 100, height: 100, dpr: 1 }, theme: { surface: [1,1,1,1], paper: [1,1,1,1], grid: [0,0,0,1], cardRadius: 16, cardShadow: [], lines: {}, ring: {} }, camera: { x: 0, y: 0, scale: 1 }, reducedMotion: false });
    send(scene(0));
    send({ kind: 'surface', id: 'conversation', role: 'chat', rect: { x: 0, y: 0, width: 100, height: 100 }, image: { width: 100, height: 100 } });
    frame!();
    expect(snapshot().some(event => event.kind === 'backdrop' && event.detail === 'chat')).toBe(true);

    send({ kind: 'chat-exit-begin', id: 'exit', offset: 0 });
    jest.advanceTimersByTime(400);
    frame!();
    expect(sent.some(message => message.kind === 'chat-exit-end' && message.id === 'exit')).toBe(true);
    snapshot();
    send(scene(20));
    frame!();
    expect(snapshot().some(event => event.kind === 'backdrop' && event.detail === 'chat')).toBe(false);

    send({ kind: 'chat-exit-restore', id: 'exit' });
    frame!();
    expect(snapshot().some(event => event.kind === 'backdrop' && event.detail === 'chat')).toBe(true);
  } finally { jest.useRealTimers(); (globalThis as any).self = previousSelf; }
});

import { expect, jest, test } from 'bun:test';

test('a wash staged before touchdown starts with the landing, not after another capture', async () => {
  const previousSelf = (globalThis as any).self, sent: any[] = [];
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
    const module = '../../../src/web/desktop/canvas/presenter.worker.ts?landing-wash';
    await import(module);
    const send = (data: unknown) => worker.onmessage({ data });
    const tick = (ms: number) => { jest.advanceTimersByTime(ms); frame!(); };
    const image = () => ({ width: 100, height: 100, close() {} });
    const rect = { x: 0, y: 0, width: 100, height: 100 };
    const of = (kind: string, id: string) => sent.filter(message => message.kind === kind && message.id === id);
    send({ kind: 'init', canvas: { getContext: () => gl }, viewport: { width: 100, height: 100, dpr: 1 }, theme: { surface: [1,1,1,1], paper: [1,1,1,1], grid: [0,0,0,1], cardRadius: 16, cardShadow: [], lines: {}, ring: {} }, camera: { x: 0, y: 0, scale: 1 }, reducedMotion: false });
    send({ kind: 'chat-flight-prepare', id: 'first' });
    send({ kind: 'chat-flight-prepare', id: 'first:chat' });
    send({ kind: 'surface', id: 'conversation', role: 'chat', flightId: 'first:chat', flightPrevious: true, rect, image: image() });
    send({ kind: 'surface', id: 'conversation', role: 'chat-identity', flightId: 'first', flightTransient: true, rect: { ...rect, width: 24, height: 24 }, image: image() });
    send({ kind: 'chat-flight', id: 'first', segment: 0, from: { x: 5, y: 5 }, to: { x: 50, y: 70, width: 24, height: 24 } });
    send({ kind: 'chat-flight-chat', id: 'first' });
    tick(16);
    expect(of('chat-flight-landing', 'first')).toHaveLength(0);
    let steps = 0;
    while (!of('chat-flight-landing', 'first').length && steps++ < 400) tick(16);
    // The host is told ahead of touchdown, while the circle is still flying.
    expect(of('chat-flight-landing', 'first')).toHaveLength(1);
    expect(of('chat-flight-end', 'first').filter(message => message.landed)).toHaveLength(0);
    // The staged wash arrives with its picture before landing and waits at its first frame.
    send({ kind: 'surface', id: 'conversation', role: 'chat', flightId: 'first', rect, image: image(),
      chatWash: { kind: 'start', id: 'wash', rect, center: { x: 50, y: 70 }, radius: 16, from: [0, 0, 0, 1], to: [1, 1, 1, 1], duration: 280, awaitFlight: 'first' } });
    tick(16);
    expect(of('chat-wash-end', 'wash')).toHaveLength(0);
    while (!of('chat-flight-end', 'first').some(message => message.landed) && steps++ < 800) tick(16);
    expect(of('chat-flight-end', 'first').filter(message => message.landed)).toHaveLength(1);
    expect(of('chat-flight-landing', 'first')).toHaveLength(1);
    // The wash ran its whole duration from the landing, with no further surface message in between.
    const surfaces = sent.filter(message => message.kind === 'surface').length;
    tick(200);
    expect(of('chat-wash-end', 'wash')).toHaveLength(0);
    tick(200);
    expect(of('chat-wash-end', 'wash')).toHaveLength(1);
    expect(sent.filter(message => message.kind === 'surface').length).toBe(surfaces);
  } finally { jest.useRealTimers(); (globalThis as any).self = previousSelf; }
});

import { expect, jest, test } from 'bun:test';
import { Compositor } from '../../../src/web/desktop/canvas/compositor';

test('the worker lands only after an exit is restored or its replacement has entered', async () => {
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
    const workerModule = (query: string) => `../../../src/web/desktop/canvas/presenter.worker.ts?${query}`;
    await import(workerModule('landing-gate'));
    const send = (data: unknown) => worker.onmessage({ data });
    const tick = (ms: number) => { jest.advanceTimersByTime(ms); frame!(); };
    const image = () => ({ width: 100, height: 100, close() {} });
    const rect = { x: 0, y: 0, width: 100, height: 100 };
    const stage = (id: string, previousId?: string) => {
      send({ kind: 'chat-flight-prepare', id });
      send({ kind: 'chat-flight-prepare', id: `${id}:chat` });
      send({ kind: 'surface', id: 'conversation', role: 'chat', flightId: `${id}:chat`, flightPrevious: true, rect, image: image() });
      send({ kind: 'surface', id: 'conversation', role: 'chat-identity', flightId: id, flightTransient: true, rect: { ...rect, width: 24, height: 24 }, image: image() });
      send({ kind: 'chat-flight', id, previousId, segment: 0, from: { x: 5, y: 5 }, to: { x: 50, y: 70, width: 24, height: 24 }, switching: true });
      send({ kind: 'chat-flight-chat', id, switching: true });
    };
    const landed = (id: string) => sent.filter(message => message.kind === 'chat-flight-end' && message.id === id && message.landed);
    send({ kind: 'init', canvas: { getContext: () => gl }, viewport: { width: 100, height: 100, dpr: 1 }, theme: { surface: [1,1,1,1], paper: [1,1,1,1], grid: [0,0,0,1], cardRadius: 16, cardShadow: [], lines: {}, ring: {} }, camera: { x: 0, y: 0, scale: 1 }, reducedMotion: false });
    send({ kind: 'surface', id: 'conversation', role: 'chat', rect, image: image() });
    stage('first');
    send({ kind: 'chat-exit-begin', id: 'exit-a', offset: 0 });
    tick(400); // exit -> parked
    tick(2000); // the flight's trajectory is finished, but the composer is offscreen
    expect(landed('first')).toHaveLength(0);
    send({ kind: 'chat-exit-restore', id: 'wrong-owner' });
    tick(1000);
    expect(landed('first')).toHaveLength(0);
    send({ kind: 'chat-exit-restore', id: 'exit-a' });
    tick(200);
    expect(landed('first')).toHaveLength(0);
    tick(1000); tick(1); // restore completes after this frame's flight draw
    // The landing acknowledgement follows the first successfully rendered
    // frame after the restored seat is in place.
    expect(landed('first')).toHaveLength(1);

    stage('second', 'first');
    send({ kind: 'chat-exit-begin', id: 'exit-b', offset: 0 });
    tick(400);
    stage('replacement', 'second'); // consumes the parked exit and starts entrance
    tick(100);
    expect(landed('second')).toHaveLength(0);
    expect(landed('replacement')).toHaveLength(0);
    tick(2000);
    expect(landed('second')).toHaveLength(0);
    expect(landed('replacement')).toHaveLength(1);
  } finally { jest.useRealTimers(); (globalThis as any).self = previousSelf; }
});

test('a failed final render cannot acknowledge a flight or tag arrival', async () => {
  const previousSelf = (globalThis as any).self, sent: any[] = [];
  let render: ReturnType<typeof jest.spyOn> | undefined;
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
    const module = '../../../src/web/desktop/canvas/presenter.worker.ts?landing-render-failure';
    await import(module);
    const send = (data: unknown) => worker.onmessage({ data });
    const image = () => ({ width: 100, height: 100, close() {} });
    const rect = { x: 0, y: 0, width: 100, height: 100 };
    send({ kind: 'init', canvas: { getContext: () => gl }, viewport: { width: 100, height: 100, dpr: 1 }, theme: { surface: [1,1,1,1], paper: [1,1,1,1], grid: [0,0,0,1], cardRadius: 16, cardShadow: [], lines: {}, ring: {} }, camera: { x: 0, y: 0, scale: 1 }, reducedMotion: false });
    send({ kind: 'chat-flight-prepare', id: 'flight' });
    send({ kind: 'chat-flight-prepare', id: 'flight:chat' });
    send({ kind: 'surface', id: 'conversation', role: 'chat', flightId: 'flight:chat', rect, image: image() });
    send({ kind: 'surface', id: 'conversation', role: 'chat-identity', flightId: 'flight', flightTransient: true, rect, image: image() });
    send({ kind: 'chat-flight', id: 'flight', segment: 0, from: { x: 5, y: 5 }, to: rect });
    send({ kind: 'chat-flight-chat', id: 'flight' });
    send({ kind: 'surface', id: 'arrival', role: 'chat-arrival-plane', rect, image: image() });
    send({ kind: 'surface', id: 'arrival', role: 'chat-arrival-content', rect, image: image() });
    send({ kind: 'chat-arrival', id: 'arrival', rect, circle: { ...rect, width: 24, height: 24 }, label: rect, elapsed: 0 });
    frame!(); // Commit the source pose before the last frame is attempted.
    render = jest.spyOn(Compositor.prototype, 'render').mockImplementationOnce(() => { throw new Error('render failed'); });
    jest.advanceTimersByTime(2000); frame!();
    expect(sent.some(message => message.kind === 'error' && message.message.includes('render failed'))).toBe(true);
    expect(sent.some(message => message.kind === 'chat-flight-end' && message.id === 'flight' && message.landed)).toBe(false);
    expect(sent.some(message => message.kind === 'chat-arrival-end' && message.id === 'arrival')).toBe(false);
    frame!();
    expect(sent.filter(message => message.kind === 'chat-flight-end' && message.id === 'flight' && message.landed)).toHaveLength(1);
    expect(sent.filter(message => message.kind === 'chat-arrival-end' && message.id === 'arrival')).toHaveLength(1);
  } finally { render?.mockRestore(); jest.useRealTimers(); (globalThis as any).self = previousSelf; }
});

test('a failed first render does not spend unseen flight or carrier time', async () => {
  const previousSelf = (globalThis as any).self;
  let render: ReturnType<typeof jest.spyOn> | undefined;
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
    const worker = { postMessage() {}, requestAnimationFrame(callback: () => void) { frame = callback; return 1; }, onmessage: undefined as any };
    (globalThis as any).self = worker;
    const module = '../../../src/web/desktop/canvas/presenter.worker.ts?first-flight-render';
    await import(module);
    const send = (data: unknown) => worker.onmessage({ data });
    const image = () => ({ width: 24, height: 24, close() {} });
    const icon = { x: 0, y: 0, width: 24, height: 24 };
    send({ kind: 'init', canvas: { getContext: () => gl }, viewport: { width: 800, height: 600, dpr: 1 }, theme: { surface: [1,1,1,1], paper: [1,1,1,1], grid: [0,0,0,1], cardRadius: 16, cardShadow: [], lines: {}, ring: {} }, camera: { x: 0, y: 0, scale: 1 }, reducedMotion: false });
    send({ kind: 'chat-flight-prepare', id: 'flight' }); send({ kind: 'chat-flight-prepare', id: 'flight:chat' });
    send({ kind: 'surface', id: 'conversation', role: 'chat-identity', flightId: 'flight', flightTransient: true, rect: icon, image: image() });
    send({ kind: 'chat-flight', id: 'flight', segment: 0, from: { x: 200, y: 100 }, to: { x: 100, y: 400, width: 24, height: 24 },
      seatMotion: { from: { x: 300, y: 400, width: 24, height: 24 }, duration: 520 } });
    send({ kind: 'chat-flight-chat', id: 'flight' });
    const positions: number[] = [];
    render = jest.spyOn(Compositor.prototype, 'render').mockImplementation((_surface, draws: any[]) => {
      const flight = draws.find(draw => draw.kind === 0 && draw.texture && draw.rect.width === 24 && draw.rect.height === 24);
      if (flight) positions.push(flight.rect.x);
      if (positions.length === 1) throw new Error('first render failed');
    });
    jest.advanceTimersByTime(100); frame!();
    jest.advanceTimersByTime(200); frame!();
    expect(positions).toEqual([188, 188]); // Both attempts start exactly at the source.
  } finally { render?.mockRestore(); jest.useRealTimers(); (globalThis as any).self = previousSelf; }
});

test('replacement carrier moves the visible predecessor and preserves the handoff pose', async () => {
  const previousSelf = (globalThis as any).self;
  let render: ReturnType<typeof jest.spyOn> | undefined;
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
    const worker = { postMessage() {}, requestAnimationFrame(callback: () => void) { frame = callback; return 1; }, onmessage: undefined as any };
    (globalThis as any).self = worker;
    const module = '../../../src/web/desktop/canvas/presenter.worker.ts?replacement-seat-continuity';
    await import(module);
    const send = (data: unknown) => worker.onmessage({ data });
    const image = () => ({ width: 24, height: 24, close() {} }), icon = { x: 0, y: 0, width: 24, height: 24 };
    send({ kind: 'init', canvas: { getContext: () => gl }, viewport: { width: 800, height: 600, dpr: 1 }, theme: { surface: [1,1,1,1], paper: [1,1,1,1], grid: [0,0,0,1], cardRadius: 16, cardShadow: [], lines: {}, ring: {} }, camera: { x: 0, y: 0, scale: 1 }, reducedMotion: false });
    const prepare = (id: string) => { send({ kind: 'chat-flight-prepare', id }); send({ kind: 'chat-flight-prepare', id: `${id}:chat` });
      send({ kind: 'surface', id: 'conversation', role: 'chat-identity', flightId: id, flightTransient: true, rect: icon, image: image() }); };
    const seat = { x: 300, y: 400, width: 24, height: 24 }, target = { ...seat, x: 100 };
    prepare('old'); send({ kind: 'chat-flight', id: 'old', segment: 0, from: { x: 200, y: 100 }, to: seat }); send({ kind: 'chat-flight-chat', id: 'old' });
    const positions: number[] = [];
    render = jest.spyOn(Compositor.prototype, 'render').mockImplementation((_surface, draws: any[]) => {
      const picture = draws.find(draw => draw.kind === 0 && draw.texture && draw.rect.width >= 24 && draw.rect.width < 31);
      if (picture) positions.push(picture.rect.x + picture.rect.width / 2);
    });
    frame!(); jest.advanceTimersByTime(220); frame!();
    const startedAt = performance.timeOrigin + performance.now();
    send({ kind: 'chat-flight-seat', id: 'old', from: seat, to: target, duration: 520, startedAt });
    jest.advanceTimersByTime(40); frame!();
    const moved = positions.at(-1)!;
    expect(moved).toBeLessThan(positions.at(-2)!);
    prepare('next'); send({ kind: 'chat-flight', id: 'next', previousId: 'old', segment: 0, from: { x: 700, y: 100 }, to: target,
      seatMotion: { from: seat, duration: 520, startedAt, replacement: true } });
    send({ kind: 'chat-flight-chat', id: 'next' }); frame!();
    expect(positions.at(-1)).toBeCloseTo(moved, 5);
  } finally { render?.mockRestore(); jest.useRealTimers(); (globalThis as any).self = previousSelf; }
});

test('an early collapse rebases from the unpresented seat instead of adding its full travel twice', async () => {
  const previousSelf = (globalThis as any).self;
  let render: ReturnType<typeof jest.spyOn> | undefined;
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
    const worker = { postMessage() {}, requestAnimationFrame(callback: () => void) { frame = callback; return 1; }, onmessage: undefined as any };
    (globalThis as any).self = worker;
    const module = '../../../src/web/desktop/canvas/presenter.worker.ts?early-seat-interruption';
    await import(module);
    const send = (data: unknown) => worker.onmessage({ data });
    const image = () => ({ width: 24, height: 24, close() {} }), icon = { x: 0, y: 0, width: 24, height: 24 };
    send({ kind: 'init', canvas: { getContext: () => gl }, viewport: { width: 800, height: 600, dpr: 1 }, theme: { surface: [1,1,1,1], paper: [1,1,1,1], grid: [0,0,0,1], cardRadius: 16, cardShadow: [], lines: {}, ring: {} }, camera: { x: 0, y: 0, scale: 1 }, reducedMotion: false });
    send({ kind: 'chat-flight-prepare', id: 'flight' }); send({ kind: 'chat-flight-prepare', id: 'flight:chat' });
    send({ kind: 'surface', id: 'conversation', role: 'chat-identity', flightId: 'flight', flightTransient: true, rect: icon, image: image() });
    const preview = { x: 356, y: 400, width: 24, height: 24 }, expanded = { ...preview, x: 156 };
    send({ kind: 'chat-flight', id: 'flight', segment: 0, from: { x: 216, y: 100 }, to: expanded,
      seatMotion: { from: preview, duration: 520, startedAt: performance.timeOrigin + performance.now() } });
    send({ kind: 'chat-flight-chat', id: 'flight' });
    jest.advanceTimersByTime(20);
    send({ kind: 'chat-flight-seat', id: 'flight', from: expanded, to: preview, duration: 380, response: .3, startedAt: performance.timeOrigin + performance.now() });
    const positions: number[] = [];
    render = jest.spyOn(Compositor.prototype, 'render').mockImplementation((_surface, draws: any[]) => {
      const picture = draws.find(draw => draw.kind === 0 && draw.texture && draw.rect.width >= 24 && draw.rect.width < 31);
      if (picture) positions.push(picture.rect.x + picture.rect.width / 2);
    });
    frame!(); jest.advanceTimersByTime(500); frame!();
    expect(positions[0]).toBeCloseTo(216, 5);
    expect(positions[1]).toBeCloseTo(368, 1); // The seat is preview, not preview + 200px.
  } finally { render?.mockRestore(); jest.useRealTimers(); (globalThis as any).self = previousSelf; }
});

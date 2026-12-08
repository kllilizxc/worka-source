import { expect, jest, test } from 'bun:test';

test('identical updates keep backdrop targets, but changed or locally restored scene data redraws them', async () => {
  const previousSelf = (globalThis as any).self, sent: any[] = [], deleted: any[] = [];
  try {
    jest.useFakeTimers();
    const gl = new Proxy({} as Record<string, any>, { get(_target, name: string) {
      if (name === 'getShaderParameter' || name === 'getProgramParameter') return () => true;
      if (name === 'getParameter') return () => 4096;
      if (name === 'deleteTexture') return (texture: unknown) => deleted.push(texture);
      if (name.startsWith('create')) return () => ({});
      if (/^[A-Z0-9_]+$/.test(name)) return 1;
      return () => {};
    } });
    let frame: (() => void) | undefined;
    const worker = { postMessage(message: unknown) { sent.push(message); }, requestAnimationFrame(callback: () => void) { frame = callback; return 1; }, onmessage: undefined as any };
    (globalThis as any).self = worker;
    const module = '../../../src/web/desktop/canvas/presenter.worker.ts?world-invalidation';
    await import(module);
    const send = (data: unknown) => worker.onmessage({ data });
    const trace = () => { send({ kind: 'snapshot' }); return sent.at(-1).state.events as Array<{ kind: string; detail?: string }>; };
    const viewport = { width: 100, height: 100, dpr: 1 }, rect = { x: 0, y: 0, width: 100, height: 100 };
    const theme = { surface: [1,1,1,1], paper: [1,1,1,1], grid: [0,0,0,1], cardRadius: 16, cardShadow: [], lines: {}, ring: {} };
    const scene = (x: number) => ({ kind: 'scene', notes: [{ id: 'note', x, y: 10, width: 40, height: 40, order: 0 }], groups: [], bubbles: [], relations: [], drawMode: false });
    send({ kind: 'init', canvas: { getContext: () => gl }, viewport, theme, camera: { x: 0, y: 0, scale: 1 }, reducedMotion: false });
    send(scene(10));
    send({ kind: 'surface', id: 'chrome', role: 'chrome', rect, image: { width: 100, height: 100 } });
    frame!();
    expect(trace().some(event => event.kind === 'backdrop' && event.detail === 'world')).toBe(true);

    const beforeDelete = deleted.length;
    send(scene(10)); send({ kind: 'theme', theme: { ...theme }, reducedMotion: true }); send({ kind: 'viewport', viewport: { ...viewport } });
    frame!();
    expect(trace().some(event => event.kind === 'backdrop' && event.detail === 'world')).toBe(false);
    expect(deleted).toHaveLength(beforeDelete);

    send(scene(20)); frame!();
    expect(trace().some(event => event.kind === 'backdrop' && event.detail === 'world')).toBe(true);
    send({ kind: 'theme', theme: { ...theme, surface: [0,0,0,1] }, reducedMotion: false }); frame!();
    expect(trace().some(event => event.kind === 'backdrop' && event.detail === 'world')).toBe(true);
    send({ kind: 'viewport', viewport: { ...viewport, width: 120 } }); frame!();
    expect(trace().some(event => event.kind === 'backdrop' && event.detail === 'world')).toBe(true);
    expect(deleted.length).toBeGreaterThan(beforeDelete);

    // An identical incoming scene can still restore a locally dragged note.
    send({ kind: 'pointer', type: 'down', pointerId: 1, x: 25, y: 20, button: 0, target: { kind: 'note', id: 'note' } });
    send({ kind: 'pointer', type: 'move', pointerId: 1, x: 45, y: 20, button: 0 });
    send({ kind: 'pointer', type: 'up', pointerId: 1, x: 45, y: 20, button: 0 });
    frame!(); trace();
    send(scene(20)); frame!();
    expect(trace().some(event => event.kind === 'backdrop' && event.detail === 'world')).toBe(true);
  } finally { jest.useRealTimers(); (globalThis as any).self = previousSelf; }
});

import { expect, test } from 'bun:test';

test('a failed card-colour pass does not prevent the next note from opening', async () => {
  const previous = (globalThis as any).self, sent: any[] = [], deleted: unknown[] = [];
  let failColor = false, sequence = 0;
  const gl = new Proxy({} as Record<string, any>, { get(_target, name: string) {
    if (name === 'getShaderParameter' || name === 'getProgramParameter') return () => true;
    if (name === 'getParameter') return () => 4096;
    if (name === 'createTexture') return () => ({ texture: ++sequence });
    if (name === 'deleteTexture') return (value: unknown) => deleted.push(value);
    if (name === 'drawArrays') return () => { if (failColor) throw new Error('colour pass unavailable'); };
    if (name.startsWith('create')) return () => ({});
    if (/^[A-Z0-9_]+$/.test(name)) return 1;
    return () => {};
  } });
  const worker = { postMessage(message: unknown) { sent.push(message); }, requestAnimationFrame() { return 1; }, onmessage: undefined as any };
  const send = (data: unknown) => worker.onmessage({ data });
  const rect = { x: 0, y: 0, width: 40, height: 40 };
  const note = (id: string) => ({ id, ...rect, order: 1 });
  try {
    (globalThis as any).self = worker;
    const module = '../../../src/web/desktop/canvas/presenter.worker.ts?card-colour-fallback';
    await import(module);
    send({ kind: 'init', canvas: { getContext: () => gl }, viewport: { width: 100, height: 100, dpr: 1 }, theme: { surface: [1, 1, 1, 1], lines: { link: {} }, ring: {} }, camera: { x: 0, y: 0, scale: 1 }, reducedMotion: false });
    send({ kind: 'scene', notes: [note('a'), note('b')], groups: [], bubbles: [], relations: [], drawMode: false });
    for (const id of ['a', 'b']) send({ kind: 'surface', id, role: 'card', rect, image: { width: 40, height: 40, close() {} } });
    send({ kind: 'detail', noteId: 'a', open: true });
    failColor = true;
    send({ kind: 'detail', noteId: 'b', open: true });
    send({ kind: 'snapshot' });
    expect(sent.at(-1).state.detail).toMatchObject({ noteId: 'b', moving: true });
    expect(sent).toContainEqual({ kind: 'detail-phase', noteId: 'a', phase: 'closed' });
    expect(sent).toContainEqual({ kind: 'detail-phase', noteId: 'b', phase: 'moving' });
    expect(sent.filter(message => message.kind === 'error')).toEqual([]);
    // One texture was the old fill, the other is the failed new fill.
    expect(deleted).toHaveLength(2);
  } finally { (globalThis as any).self = previous; }
});

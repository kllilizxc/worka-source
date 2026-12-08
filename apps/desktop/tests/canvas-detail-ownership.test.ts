import { expect, test } from 'bun:test';

test('replacing or deleting an open note releases its detail pictures and ignores late captures', async () => {
  const previous = (globalThis as any).self, sent: any[] = [], deleted: unknown[] = [];
  let textures = 0, closed = 0;
  const gl = new Proxy({} as Record<string, any>, { get(_target, name: string) {
    if (name === 'getShaderParameter' || name === 'getProgramParameter') return () => true;
    if (name === 'getParameter') return () => 4096;
    if (name === 'createTexture') return () => ({ texture: ++textures });
    if (name === 'deleteTexture') return (texture: unknown) => deleted.push(texture);
    if (name.startsWith('create')) return () => ({});
    if (/^[A-Z0-9_]+$/.test(name)) return 1;
    return () => {};
  } });
  const worker = { postMessage(message: unknown) { sent.push(message); }, requestAnimationFrame() { return 1; }, onmessage: undefined as any };
  const rect = { x: 0, y: 0, width: 40, height: 40 };
  const surface = (id: string, role: string) => ({ kind: 'surface', id, role, rect, image: { width: 40, height: 40, close() { closed++; } } });
  const note = (id: string) => ({ id, x: 0, y: 0, width: 40, height: 40, order: 1 });
  const scene = (notes: unknown[]) => ({ kind: 'scene', notes, groups: [], bubbles: [], relations: [], drawMode: false });
  const send = (data: unknown) => worker.onmessage({ data });
  const ids = () => { send({ kind: 'snapshot' }); return sent.at(-1).state.pictures.map((picture: { id: string }) => picture.id); };
  try {
    (globalThis as any).self = worker;
    // The presenter installs itself on the current worker global at import
    // time; a distinct module URL keeps this test isolated from other workers.
    const module = '../../../src/web/desktop/canvas/presenter.worker.ts?detail-ownership';
    await import(module);
    send({ kind: 'init', canvas: { getContext: () => gl }, viewport: { width: 100, height: 100, dpr: 1 }, theme: { surface: [1, 1, 1, 1], lines: { link: {} }, ring: {} }, camera: { x: 0, y: 0, scale: 1 }, reducedMotion: false });
    // Restored surfaces may be posted before the board's first scene message.
    send(surface('initial', 'identity'));
    send(surface('orphan', 'identity'));
    expect(ids()).toContain('initial:identity');
    send(scene([note('initial'), note('a'), note('b')]));
    expect(ids()).not.toContain('orphan:identity');
    send(scene([note('a'), note('b')]));
    expect(ids()).not.toContain('initial:identity');
    send(surface('a', 'card')); send(surface('b', 'card'));
    const baseDeleted = deleted.length, baseClosed = closed;
    send({ kind: 'detail', noteId: 'a', open: true });
    for (const role of ['detail', 'expanded', 'identity', 'identity-paper']) send(surface('a', role));
    expect(ids()).toEqual(expect.arrayContaining(['a:detail', 'a:expanded', 'a:identity', 'a:identity-paper']));
    send({ kind: 'detail', noteId: 'b', open: true });
    expect(ids().filter((id: string) => id.startsWith('a:'))).toEqual(['a:card']);
    expect(deleted).toHaveLength(baseDeleted + 5);
    send(surface('a', 'identity'));
    expect(closed).toBe(baseClosed + 5);
    expect(ids()).not.toContain('a:identity');
    for (const role of ['detail', 'expanded', 'identity', 'identity-paper']) send(surface('b', role));
    send(scene([note('a')]));
    expect(ids().filter((id: string) => id.startsWith('b:'))).toEqual([]);
    expect(deleted).toHaveLength(baseDeleted + 11);
    // Repeated scene updates must not retire the guard before an already
    // scheduled capture of the deleted note reaches the presenter.
    send(scene([note('a')]));
    send(surface('b', 'identity'));
    expect(ids()).not.toContain('b:identity');
    // A re-added note can open before its next scene update and accept the
    // newly registered identity; this is a new owner, not a late capture.
    send({ kind: 'detail', noteId: 'b', open: true });
    send(surface('b', 'identity'));
    expect(ids()).toContain('b:identity');
    send(scene([note('a'), note('b')]));
    expect(ids()).toContain('b:identity');
    expect(sent.filter(message => message.kind === 'error')).toEqual([]);
  } finally { (globalThis as any).self = previous; }
});

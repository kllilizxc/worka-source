import { expect, test } from 'bun:test';
import { Compositor } from '../../../src/web/desktop/canvas/compositor';

function fixture(fail?: string) {
  const texture = {}, framebuffer = {}, deletedTextures: unknown[] = [], deletedFrames: unknown[] = [], bindings: unknown[] = [];
  const gl = new Proxy({} as Record<string, any>, { get(_target, name: string) {
    if (name === 'createTexture') return () => fail === 'texture-null' ? null : texture;
    if (name === 'createFramebuffer') return () => { if (fail === 'framebuffer-throw') throw new Error('framebuffer-throw'); return fail === 'framebuffer-null' ? null : framebuffer; };
    if (name === 'deleteTexture') return (value: unknown) => deletedTextures.push(value);
    if (name === 'deleteFramebuffer') return (value: unknown) => deletedFrames.push(value);
    if (name === 'bindFramebuffer') return (_target: unknown, value: unknown) => bindings.push(value);
    if (name === 'texParameteri' || name === 'texImage2D' || name === 'framebufferTexture2D') return () => { if (fail === name) throw new Error(name); };
    if (/^[A-Z0-9_]+$/.test(name)) return 1;
    return () => {};
  } });
  const compositor = Object.create(Compositor.prototype) as Compositor;
  Object.assign(compositor, { gl, canvas: { width: 100, height: 80 }, paint() { if (fail === 'paint') throw new Error('paint'); } });
  return { compositor, texture, framebuffer, deletedTextures, deletedFrames, bindings };
}

test.each(['framebuffer-null', 'framebuffer-throw', 'texImage2D', 'framebufferTexture2D', 'paint'])('failed snapshot at %s releases its allocations and unbinds', failure => {
  const f = fixture(failure);
  expect(() => f.compositor.snapshot([])).toThrow();
  expect(f.deletedTextures).toEqual([f.texture]);
  expect(f.deletedFrames).toEqual(failure.startsWith('framebuffer-') ? [] : [f.framebuffer]);
  expect(f.bindings.at(-1)).toBeNull();
});

test('snapshot texture setup failures release the partial texture', () => {
  const f = fixture('texParameteri');
  expect(() => f.compositor.snapshot([])).toThrow('texParameteri');
  expect(f.deletedTextures).toEqual([f.texture]);
  expect(f.deletedFrames).toEqual([]);
  expect(() => fixture('texture-null').compositor.snapshot([])).toThrow('texture unavailable');
});

test('successful snapshot returns its owned texture and releases only its temporary framebuffer', () => {
  const f = fixture();
  expect(f.compositor.snapshot([])).toBe(f.texture);
  expect(f.deletedTextures).toEqual([]);
  expect(f.deletedFrames).toEqual([f.framebuffer]);
  expect(f.bindings.at(-1)).toBeNull();
});

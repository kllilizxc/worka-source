import { expect, test } from 'bun:test';
import { Compositor } from '../../../src/web/desktop/canvas/compositor';

function fixture() {
  const old = {}, deleted: unknown[] = [], uploaded: unknown[] = [];
  let lost = false, reject = false, maxReads = 0, errorReads = 0, created = 0;
  const constants = { MAX_TEXTURE_SIZE: 1, TEXTURE_2D: 2, RGBA8: 3 };
  const gl = new Proxy({} as Record<string, any>, { get(_target, key: string) {
    if (key in constants) return constants[key as keyof typeof constants];
    if (key === 'getParameter') return () => { maxReads++; return 4096; };
    if (key === 'getError') return () => { errorReads++; throw new Error('GPU round trip'); };
    if (key === 'isContextLost') return () => lost;
    if (key === 'getShaderParameter' || key === 'getProgramParameter') return () => true;
    if (key === 'texElementImage2D') return (_target: number, _format: number, image: unknown) => { if (reject) throw new Error('upload rejected'); uploaded.push(image); };
    if (key === 'deleteTexture') return (texture: unknown) => { deleted.push(texture); };
    if (key === 'createTexture') return () => ({ texture: ++created });
    if (key.startsWith('create')) return () => ({});
    if (/^[A-Z0-9_]+$/.test(key)) return 4;
    return () => {};
  } });
  const compositor = new Compositor({ getContext: () => gl } as unknown as OffscreenCanvas);
  return { compositor, old: old as WebGLTexture, deleted, uploaded,
    lost(value: boolean) { lost = value; }, reject(value: boolean) { reject = value; },
    counts() { return { maxReads, errorReads, created }; } };
}

test('oversize pictures are rejected before touching an existing texture', () => {
  const f = fixture(), before = f.counts();
  expect(() => f.compositor.upload({ width: 4097, height: 10 }, f.old)).toThrow('maximum texture size');
  expect(() => f.compositor.upload({ width: 10, height: 4097 }, f.old)).toThrow('maximum texture size');
  expect(f.uploaded).toEqual([]);
  expect(f.deleted).toEqual([]);
  expect(f.counts()).toEqual(before);
});

test('a lost context does not replace the previous picture', () => {
  const f = fixture(); f.lost(true);
  expect(() => f.compositor.upload({ width: 8, height: 8 }, f.old)).toThrow('context lost');
  expect(f.uploaded).toEqual([]);
  expect(f.deleted).toEqual([]);
});

test('a throwing upload leaves the old texture owned and frees a new one', () => {
  const f = fixture(); f.reject(true);
  expect(() => f.compositor.upload({ width: 8, height: 8 }, f.old)).toThrow('upload rejected');
  expect(f.deleted).toEqual([]);
  expect(() => f.compositor.upload({ width: 8, height: 8 })).toThrow('upload rejected');
  expect(f.deleted).toHaveLength(1);
  expect(f.deleted[0]).not.toBe(f.old);
});

test('successful uploads use the cached limit without reading GPU error state', () => {
  const f = fixture(), image = { width: 4096, height: 8 };
  expect(f.compositor.upload(image, f.old)).toBe(f.old);
  expect(f.compositor.upload(image, f.old)).toBe(f.old);
  expect(f.uploaded).toEqual([image, image]);
  expect(f.counts().maxReads).toBe(1);
  expect(f.counts().errorReads).toBe(0);
});

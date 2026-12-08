import { expect, test } from 'bun:test';
import { Compositor } from '../../../src/web/desktop/canvas/compositor';
import { noteTitleDraw } from '../../../src/web/desktop/canvas/note-title';

test('card colour is produced as a GPU picture without a synchronous readback', () => {
  const source = {}, color = {}, framebuffer = {}, events: string[] = [];
  const gl = new Proxy({} as Record<string, any>, { get(_target, name: string) {
    if (name === 'createTexture') return () => color;
    if (name === 'createFramebuffer') return () => framebuffer;
    if (name === 'readPixels') return () => { throw new Error('synchronous GPU readback'); };
    if (name === 'drawArrays') return () => events.push('draw');
    if (name === 'deleteFramebuffer') return () => events.push('deleteFramebuffer');
    if (/^[A-Z0-9_]+$/.test(name)) return 1;
    return () => {};
  } });
  const compositor = Object.create(Compositor.prototype) as Compositor;
  Object.assign(compositor, { gl, cardColorProgram: {}, cardColorPoints: {} });
  expect(compositor.cardColor(source as WebGLTexture, 80, 80, [
    { x: 10, y: 40 }, { x: 70, y: 40 }, { x: 40, y: 10 }, { x: 40, y: 70 },
  ])).toBe(color);
  expect(events).toEqual(['draw', 'deleteFramebuffer']);
});

test('a missing card-colour framebuffer releases its new texture', () => {
  const color = {}, deleted: unknown[] = [];
  const gl = new Proxy({} as Record<string, any>, { get(_target, name: string) {
    if (name === 'createTexture') return () => color;
    if (name === 'createFramebuffer') return () => null;
    if (name === 'deleteTexture') return (texture: unknown) => deleted.push(texture);
    if (/^[A-Z0-9_]+$/.test(name)) return 1;
    return () => {};
  } });
  const compositor = Object.create(Compositor.prototype) as Compositor;
  Object.assign(compositor, { gl });
  expect(() => compositor.cardColor({} as WebGLTexture, 40, 40, [])).toThrow('framebuffer unavailable');
  expect(deleted).toEqual([color]);
});

test('sampled card waits for both title captures so a late paper title cannot change its ink', () => {
  const ink = { texture: {} as WebGLTexture }, paper = { texture: {} as WebGLTexture }, fill = {} as WebGLTexture;
  const rect = { x: 0, y: 0, width: 20, height: 20 }, dark = [0, 0, 0, 1] as const, light = [1, 1, 1, 1] as const;
  expect(noteTitleDraw(ink, undefined, fill, rect, rect, 1, dark, light)).toBeUndefined();
  expect(noteTitleDraw(undefined, paper, fill, rect, rect, 1, dark, light)).toBeUndefined();
  expect(noteTitleDraw(ink, paper, fill, rect, rect, 1, dark, light)).toMatchObject({ kind: 14, texture: ink.texture, mask: paper.texture, colorSource: fill });
  // With no captured card, the theme fallback needs only the normal title.
  expect(noteTitleDraw(ink, undefined, undefined, rect, rect, 1, dark, light)).toMatchObject({ kind: 0, texture: ink.texture });
});

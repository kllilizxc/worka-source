import { describe, expect, test } from 'bun:test';
import { bubbleExpanded, bubbleSeat, revealEase, WorldChrome } from '../../../src/web/desktop/canvas/world-chrome';
import { screenRect, type Camera, type Rect } from '../../../src/web/desktop/canvas/scene';
import type { Draw } from '../../../src/web/desktop/canvas/compositor';
import type { PresenterTheme, Rgba, SceneBubble } from '../../../src/web/desktop/canvas/protocol';

const idle = { hovered: false, focused: false, lentSignal: false };
const bubble = { title: 'Chat', state: 'idle', palette: 'blue', glyph: 'bubble' as const, selected: false, crowded: false };
const blue: Rgba = [.15, .4, .8, 1];
const line = { color: blue, width: 1, dash: null, opacity: 1 };
const theme: PresenterTheme = {
  surface: [1, 1, 1, 1], scrim: [0, 0, 0, .2], paper: [.95, .96, .97, 1], ink: [.1, .1, .1, 1],
  groupFill: [0, 0, 0, 0], cardShadow: [], popoverShadow: [], liquid: false, grid: [.5, .5, .5, 1], cardRadius: 16, detailRadius: 24,
  lines: { enabled: line, disabled: line, running: line, failed: line, 'needs-input': line, selected: line, link: line },
  ring: { color: blue, width: 2 },
  worldChrome: { font: 'sans-serif', bodySize: 14, smallSize: 12, captionSize: 11, controlHeight: 28, touchHeight: 44,
    primary: blue, success: [.1, .7, .3, 1], warning: [.9, .65, .1, 1], danger: [.8, .15, .1, 1], hover: [0, 0, 0, .06], accent: [.8, .9, 1, 1],
    palettes: { blue }, hoverShadow: [], smallShadow: [], groupBorder: false },
};

/** Only raster APIs are substituted: all shape commands and cache decisions
 * come from the production WorldChrome renderer. */
function chromeFixture() {
  const previous = new Map(['OffscreenCanvas', 'Path2D'].map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  let rasterizations = 0;
  const uploads: ImageBitmap[] = [];
  class Canvas {
    constructor(readonly width: number, readonly height: number) {}
    private readonly context = {
      font: '', fillStyle: '', strokeStyle: '', textAlign: '', textBaseline: '', lineWidth: 1, lineCap: '', lineJoin: '',
      measureText: (text: string) => ({ width: text.length * 7 }),
      scale() {}, translate() {}, save() {}, restore() {}, beginPath() {}, arc() {}, fill() {}, stroke() {}, fillText() {},
    };
    getContext() { return this.context; }
    transferToImageBitmap() { rasterizations++; return { width: this.width, height: this.height, close() {} }; }
  }
  Object.defineProperty(globalThis, 'OffscreenCanvas', { configurable: true, writable: true, value: Canvas });
  Object.defineProperty(globalThis, 'Path2D', { configurable: true, writable: true, value: class { constructor(readonly path: string) {} } });
  const renderer = new WorldChrome(bitmap => {
    uploads.push(bitmap);
    return { id: uploads.length } as unknown as WebGLTexture;
  }, () => {});
  return {
    renderer, uploads,
    get rasterizations() { return rasterizations; },
    draw(chrome: Partial<NonNullable<SceneBubble['chrome']>>, { id = 'test', camera = { x: 0, y: 0, scale: 1 }, time = 0, reduced = false }: {
      id?: string; camera?: Camera; time?: number; reduced?: boolean;
    } = {}) {
      const draws: Draw[] = [];
      const motion = renderer.bubble(draws, { id, x: 200, y: 100, chrome: { ...bubble, ...chrome } }, camera, theme, 1,
        { x: 0, y: 0, width: 1200, height: 800 }, time, reduced, false);
      return { draws, motion };
    },
    dispose() {
      renderer.clear();
      for (const [name, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
      }
    },
  };
}

describe('world chrome', () => {
  test('avatar and world geometry use the same camera', () => {
    const seat = bubbleSeat({x: 200, y: 100}, 44);
    expect(seat).toEqual({x:178,y:78,width:44,height:44});
    const a = screenRect(seat, {x:0,y:0,scale:1});
    const b = screenRect(seat, {x:83,y:-17,scale:1});
    expect([b.x-a.x,b.y-a.y]).toEqual([83,-17]);
  });
  test('zoom, selection, attention and crowded seats retain the shared reveal policy', () => {
    expect(bubbleExpanded(bubble,1.24,idle)).toBe(false);
    expect(bubbleExpanded(bubble,1.25,idle)).toBe(true);
    expect(bubbleExpanded({...bubble,selected:true},1,idle)).toBe(true);
    expect(bubbleExpanded({...bubble,state:'needs-input'},1,idle)).toBe(true);
    expect(bubbleExpanded({...bubble,crowded:true},2,idle)).toBe(false);
    expect(bubbleExpanded({...bubble,crowded:true},1,{...idle,hovered:true})).toBe(true);
    expect(bubbleExpanded(bubble,1,{...idle,focused:true})).toBe(true);
  });
  test('reveal easing is monotone and settles exactly', () => {
    expect(revealEase(0)).toBe(0); expect(revealEase(1)).toBe(1);
    for(let i=1;i<=100;i++) expect(revealEase(i/100)).toBeGreaterThanOrEqual(revealEase((i-1)/100));
  });

  test('unread, failed and input states draw 12px status dots with 8px colored centers and no state ring', () => {
    const f = chromeFixture();
    try {
      for (const [state, color] of [['unread', theme.worldChrome!.success], ['failed', theme.worldChrome!.danger], ['needs-input', theme.worldChrome!.warning]] as const) {
        const { draws, motion } = f.draw({ state }, { id: state });
        expect(motion.pulse).toBe(false);
        expect(draws.filter(draw => draw.kind === 5)).toHaveLength(0);
        const fills = draws.filter(draw => draw.kind === 1);
        expect(fills).toHaveLength(3);
        const [paper, outer, inner] = fills as [Draw, Draw, Draw];
        const face = draws.find(draw => draw.kind === 0 && draw.rect.width === 34)!;
        expect(paper.color).toEqual(theme.paper);
        expect(outer.rect).toEqual({ x: face.rect.x + 21, y: face.rect.y + 1, width: 12, height: 12 });
        expect(inner.rect).toEqual({ x: outer.rect.x + 2, y: outer.rect.y + 2, width: 8, height: 8 });
        expect([outer.radius, inner.radius]).toEqual([6, 4]);
        expect([outer.opacity, inner.opacity]).toEqual([1, 1]);
        expect(outer.color).toEqual(theme.paper);
        expect(inner.color).toEqual(color);
      }
    } finally { f.dispose(); }
  });

  test('running uses a complete breathing ring, including selected and lent states, without rerasterizing', () => {
    const f = chromeFixture();
    try {
      let expanded!: ReturnType<typeof f.draw>;
      for (const selected of [false, true]) {
        const frame = f.draw({ state: 'running', selected }, { id: selected ? 'selected' : 'compact' });
        const fills = frame.draws.filter(draw => draw.kind === 1), rings = frame.draws.filter(draw => draw.kind === 5);
        expect(fills).toHaveLength(1);
        expect(rings).toHaveLength(1);
        const paper = fills[0]!, ring = rings[0]!;
        expect(ring.clip).toEqual({ x: paper.rect.x - .5, y: paper.rect.y - .5, width: paper.rect.width + 1, height: paper.rect.height + 1 });
        expect(ring.radius).toBe(paper.radius + .5);
        expect(ring.softness).toBe(1);
        expect(ring.pattern).toBeUndefined();
        expect(ring.color).toEqual(blue);
        expect(frame.motion.pulse).toBe(true);
        if (selected) expanded = frame;
      }
      const uploaded = f.uploads.length, rasterized = f.rasterizations;
      expect(uploaded).toBeGreaterThan(0);
      f.renderer.intent('bubble', 'selected', { ...idle, lentSignal: true }, 0);
      const dim = f.draw({ state: 'running', selected: true }, { id: 'selected', time: 750 });
      const bright = f.draw({ state: 'running', selected: true }, { id: 'selected', time: 1500 });
      const ringAt = (frame: ReturnType<typeof f.draw>) => frame.draws.find(draw => draw.kind === 5)!;
      expect(dim.draws.filter(draw => draw.kind === 1)).toHaveLength(1);
      expect(dim.motion.pulse).toBe(true);
      expect(ringAt(dim).clip).toEqual(ringAt(expanded).clip);
      expect(ringAt(dim).opacity).toBeLessThan(ringAt(expanded).opacity);
      expect(ringAt(bright).opacity).toBeCloseTo(ringAt(expanded).opacity);
      expect(f.uploads).toHaveLength(uploaded);
      expect(f.renderer.uploads).toBe(uploaded);
      expect(f.rasterizations).toBe(rasterized);
    } finally { f.dispose(); }
  });

  test('reduced motion keeps a visible static running ring and requests no pulse frames', () => {
    const f = chromeFixture();
    try {
      const first = f.draw({ state: 'running', selected: true }, { reduced: true });
      const uploaded = f.uploads.length, rasterized = f.rasterizations;
      const later = f.draw({ state: 'running', selected: true }, { reduced: true, time: 750 });
      const rings = first.draws.filter(draw => draw.kind === 5);
      expect(rings).toHaveLength(1);
      expect(rings[0]!.opacity).toBeGreaterThan(0);
      expect(first.draws.filter(draw => draw.kind === 1)).toHaveLength(1);
      expect(first.draws.filter(draw => draw.kind === 2)).toHaveLength(0);
      expect(first.motion).toEqual({ transition: false, pulse: false });
      expect(later.motion).toEqual(first.motion);
      expect(later.draws).toEqual(first.draws);
      expect(f.uploads).toHaveLength(uploaded);
      expect(f.rasterizations).toBe(rasterized);
    } finally { f.dispose(); }
  });

  test('camera pan and zoom move status dots and the running ring with their avatar without new texture uploads', () => {
    const f = chromeFixture();
    const expectRect = (actual: Rect, expected: Rect) => {
      for (const axis of ['x', 'y', 'width', 'height'] as const) expect(actual[axis]).toBeCloseTo(expected[axis], 8);
    };
    try {
      const baseline = ['unread', 'running'].map(state => ({ state, frame: f.draw({ state, selected: true }, { id: state, time: 300 }) }));
      const uploaded = f.uploads.length, rasterized = f.rasterizations;
      for (const camera of [{ x: 83, y: -17, scale: 1 }, { x: 83, y: -17, scale: 1.75 }]) {
        for (const { state, frame } of baseline) {
          const next = f.draw({ state, selected: true }, { id: state, time: 300, camera });
          expect(next.draws).toHaveLength(frame.draws.length);
          next.draws.forEach((draw, index) => {
            const before = frame.draws[index]!;
            expect(draw.kind).toBe(before.kind);
            expectRect(draw.clip, screenRect(before.clip, camera));
            expect(draw.radius).toBeCloseTo(before.radius * camera.scale);
            if (draw.kind === 0 || draw.kind === 1) expectRect(draw.rect, screenRect(before.rect, camera));
            expect(draw.texture).toBe(before.texture);
          });
        }
      }
      expect(f.uploads).toHaveLength(uploaded);
      expect(f.renderer.uploads).toBe(uploaded);
      expect(f.rasterizations).toBe(rasterized);
    } finally { f.dispose(); }
  });
});

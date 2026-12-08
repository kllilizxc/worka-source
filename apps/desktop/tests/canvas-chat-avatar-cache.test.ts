import { expect, jest, test } from 'bun:test';
import { Window } from 'happy-dom';
import { ChatAvatarCache } from '../../../src/web/desktop/canvas/chat-avatar-cache';
import { ChatPictures } from '../../../src/web/desktop/canvas/chat-handoff';
import type { CanvasDesktopHost } from '../../../src/web/desktop/canvas/host';

test('speculative pictures transfer ownership exactly once and late discard is harmless', () => {
  const pictures = new Map<string, string>(), released: string[] = [];
  const stages = new ChatPictures(pictures, image => released.push(image));
  stages.prepare('cache'); stages.update('cache', 'identity', 'icon', { transient: true }); stages.update('cache', 'tail', 'tail', { transient: true });
  stages.prepare('flight'); expect(stages.adopt('flight', 'cache')).toBe(true);
  stages.cancel('cache'); expect(released).toEqual([]);
  expect(stages.activate('flight', false)).toBe(true); expect(pictures.get('identity')).toBe('icon');
  stages.cancel('flight'); expect(released.sort()).toEqual(['icon', 'tail']);
  expect(stages.adopt('flight', 'cache')).toBe(false);
});

test('cache requires two successful uploads and exact destination, then retires on mismatch or disposal', () => {
  const previousObserver = globalThis.MutationObserver;
  let view: Window | undefined, cache: ChatAvatarCache | undefined;
  try {
    jest.useFakeTimers(); view = new Window({ url: 'http://localhost/' });
    globalThis.MutationObserver = view.MutationObserver as unknown as typeof MutationObserver;
    const doc = view.document, canvas = doc.createElement('canvas'); doc.body.append(canvas);
    const template = doc.createElement('div'); template.className = 'native-conversation-identity-flight';
    template.innerHTML = '<div class="native-conversation-avatar" style="display:grid;width:24px;height:24px;border-radius:50%;color:rgb(10, 20, 30);background-color:rgb(20, 30, 40)"><span class="native-conversation-identity-tail" style="width:54px;height:36px"></span><svg width="17" height="17"><path d="M1 2"/></svg></div>';
    doc.body.append(template);
    const surface = doc.createElement('div'); surface.innerHTML = '<div class="conversation-bubble-symbol" style="color:rgb(10, 20, 30);background-color:rgb(20, 30, 40)"><svg width="20" height="20"><path d="M1 2"/></svg></div>';
    canvas.append(surface);
    const bubble = surface.querySelector('.conversation-bubble-symbol')!;
    bubble.getBoundingClientRect = () => ({ x: 10, y: 10, left: 10, top: 10, right: 34, bottom: 34, width: 24, height: 24, toJSON() {} }) as DOMRect;
    const listeners = new Set<(message: any) => void>(), messages: any[] = [], captures = new Map<string, () => void>();
    const host = { canvas, disposed: false, onMessage(listener: (message: any) => void) { listeners.add(listener); return () => listeners.delete(listener); },
      post(message: any) { messages.push(message); }, register(_el: HTMLElement, item: { role(): string; captured(): void }) { captures.set(item.role(), item.captured); return () => {}; } } as unknown as CanvasDesktopHost;
    cache = new ChatAvatarCache(host); const unregister = cache.register('session', surface as unknown as HTMLElement);
    jest.advanceTimersByTime(100);
    const id = messages.find(message => message.kind === 'chat-avatar-prepare').id;
    const icon = template.querySelector('.native-conversation-avatar') as unknown as HTMLElement;
    captures.get('chat-identity')!(); captures.get('chat-tail')!();
    expect(cache.take('session', icon, 'flight')).toBe(false);
    for (const listener of listeners) listener({ kind: 'chat-avatar-ready', id, ok: true });
    expect(cache.take('session', icon, 'flight')).toBe(true);
    expect(messages.at(-1)).toEqual({ kind: 'chat-avatar-adopt', id: 'flight', cached: id });
    jest.advanceTimersByTime(100);
    const next = messages.filter(message => message.kind === 'chat-avatar-prepare').at(-1).id;
    captures.get('chat-identity')!(); captures.get('chat-tail')!();
    for (const listener of listeners) listener({ kind: 'chat-avatar-ready', id: next, ok: true });
    icon.style.color = 'rgb(99, 1, 1)';
    expect(cache.take('session', icon, 'flight-2')).toBe(false);
    expect(messages).toContainEqual({ kind: 'chat-avatar-discard', id: next });
    icon.style.color = 'rgb(10, 20, 30)'; jest.advanceTimersByTime(100);
    const oldIdentity = captures.get('chat-identity')!, oldTail = captures.get('chat-tail')!;
    const abandoned = messages.filter(message => message.kind === 'chat-avatar-prepare').at(-1).id;
    cache.invalidate(); jest.advanceTimersByTime(100);
    const replacement = messages.filter(message => message.kind === 'chat-avatar-prepare').at(-1).id;
    oldIdentity(); oldTail();
    expect(messages).not.toContainEqual({ kind: 'chat-avatar-check', id: abandoned });
    captures.get('chat-identity')!(); captures.get('chat-tail')!();
    for (const listener of listeners) listener({ kind: 'chat-avatar-ready', id: replacement, ok: false });
    expect(cache.take('session', icon, 'flight-3')).toBe(false);
    expect(messages).toContainEqual({ kind: 'chat-avatar-discard', id: replacement });
    unregister(); cache.dispose(); const before = messages.length;
    jest.runOnlyPendingTimers();
    for (const listener of listeners) listener({ kind: 'chat-avatar-ready', id: next, ok: true });
    expect(messages.length).toBe(before); expect(listeners.size).toBe(0);
  } finally {
    cache?.dispose(); jest.useRealTimers(); globalThis.MutationObserver = previousObserver; view?.close();
  }
});

test('worker rejects a failed cached upload and adopts only an acknowledged complete stage', async () => {
  const { Compositor } = await import('../../../src/web/desktop/canvas/compositor');
  const previousSelf = (globalThis as any).self, sent: any[] = [];
  let upload: ReturnType<typeof jest.spyOn> | undefined;
  try {
    const gl = new Proxy({} as Record<string, any>, { get(_target, name: string) {
      if (name === 'getShaderParameter' || name === 'getProgramParameter') return () => true;
      if (name === 'getParameter') return () => 4096;
      if (name.startsWith('create')) return () => ({});
      if (/^[A-Z0-9_]+$/.test(name)) return 1;
      return () => {};
    } });
    const worker = { postMessage(message: unknown) { sent.push(message); }, requestAnimationFrame() { return 1; }, onmessage: undefined as any };
    (globalThis as any).self = worker;
    const module = '../../../src/web/desktop/canvas/presenter.worker.ts?avatar-cache';
    await import(module);
    const send = (data: unknown) => worker.onmessage({ data });
    send({ kind: 'init', canvas: { getContext: () => gl }, viewport: { width: 100, height: 100, dpr: 1 }, theme: { surface: [1,1,1,1], paper: [1,1,1,1], grid: [0,0,0,1], cardRadius: 16, cardShadow: [], lines: {}, ring: {} }, camera: { x: 0, y: 0, scale: 1 }, reducedMotion: false });
    let fail = true;
    upload = jest.spyOn(Compositor.prototype, 'upload').mockImplementation(() => { if (fail) throw Error('upload failed'); return {} as WebGLTexture; });
    const image = () => ({ width: 24, height: 24, close() {} });
    const surface = (id: string, role: string) => send({ kind: 'surface', id: 'conversation', role, flightId: id, flightTransient: true, rect: { x: 0, y: 0, width: 24, height: 24 }, image: image() });
    send({ kind: 'chat-avatar-prepare', id: 'failed' }); surface('failed', 'chat-identity'); fail = false; surface('failed', 'chat-tail');
    send({ kind: 'chat-avatar-check', id: 'failed' });
    expect(sent).toContainEqual({ kind: 'chat-avatar-ready', id: 'failed', ok: false });
    send({ kind: 'chat-avatar-discard', id: 'failed' });
    send({ kind: 'chat-avatar-prepare', id: 'cached' }); surface('cached', 'chat-identity'); surface('cached', 'chat-tail');
    send({ kind: 'chat-avatar-check', id: 'cached' });
    expect(sent).toContainEqual({ kind: 'chat-avatar-ready', id: 'cached', ok: true });
    send({ kind: 'chat-flight-prepare', id: 'flight' }); send({ kind: 'chat-avatar-adopt', id: 'flight', cached: 'cached' });
    send({ kind: 'chat-avatar-discard', id: 'cached' });
    send({ kind: 'chat-flight', id: 'flight', segment: 0, from: { x: 5, y: 5 }, to: { x: 50, y: 70, width: 24, height: 24 }, startedAt: performance.timeOrigin + performance.now() });
    expect(sent).toContainEqual({ kind: 'chat-motion-activated', id: 'flight' });
  } finally { upload?.mockRestore(); (globalThis as any).self = previousSelf; }
});

test('idle cache stays bounded and replaces an offscreen bubble after the camera settles', () => {
  const previousObserver = globalThis.MutationObserver;
  let view: Window | undefined, cache: ChatAvatarCache | undefined;
  try {
    jest.useFakeTimers(); view = new Window({ url: 'http://localhost/' });
    globalThis.MutationObserver = view.MutationObserver as unknown as typeof MutationObserver;
    const doc = view.document, canvas = doc.createElement('canvas'); doc.body.append(canvas);
    const template = doc.createElement('div'); template.className = 'native-conversation-identity-flight';
    template.innerHTML = '<div class="native-conversation-avatar" style="width:24px;height:24px"><span class="native-conversation-identity-tail" style="width:54px;height:36px"></span><svg width="17" height="17"></svg></div>';
    doc.body.append(template);
    const messages: any[] = [], nodes: HTMLElement[] = [];
    const host = { canvas, disposed: false, onMessage() { return () => {}; }, post(message: any) { messages.push(message); }, register() { return () => {}; } } as unknown as CanvasDesktopHost;
    cache = new ChatAvatarCache(host);
    for (let i = 0; i < 9; i++) {
      const surface = doc.createElement('div'); surface.innerHTML = '<div class="conversation-bubble-symbol"><svg width="20" height="20"></svg></div>'; canvas.append(surface);
      const bubble = surface.querySelector('.conversation-bubble-symbol')!;
      bubble.getBoundingClientRect = () => ({ x: 10, y: 10, left: 10, top: 10, right: 34, bottom: 34, width: 24, height: 24, toJSON() {} }) as DOMRect;
      nodes.push(bubble as unknown as HTMLElement); cache.register(`session-${i}`, surface as unknown as HTMLElement);
    }
    jest.advanceTimersByTime(900);
    const prepared = messages.filter(message => message.kind === 'chat-avatar-prepare');
    expect(prepared).toHaveLength(8);
    nodes[0]!.getBoundingClientRect = () => ({ x: -100, y: 0, left: -100, top: 0, right: -76, bottom: 24, width: 24, height: 24, toJSON() {} }) as DOMRect;
    cache.warm(); jest.advanceTimersByTime(100);
    expect(messages).toContainEqual({ kind: 'chat-avatar-discard', id: prepared[0].id });
    expect(messages.filter(message => message.kind === 'chat-avatar-prepare')).toHaveLength(9);
  } finally {
    cache?.dispose(); jest.useRealTimers(); globalThis.MutationObserver = previousObserver; view?.close();
  }
});

test('large offscreen boards are scanned in bounded turns and stop once exhausted', () => {
  const previousObserver = globalThis.MutationObserver;
  let view: Window | undefined, cache: ChatAvatarCache | undefined;
  try {
    jest.useFakeTimers(); view = new Window({ url: 'http://localhost/' });
    globalThis.MutationObserver = view.MutationObserver as unknown as typeof MutationObserver;
    const doc = view.document, canvas = doc.createElement('canvas'); doc.body.append(canvas);
    const template = doc.createElement('div'); template.className = 'native-conversation-identity-flight';
    template.innerHTML = '<div class="native-conversation-avatar"><span class="native-conversation-identity-tail"></span><svg></svg></div>'; doc.body.append(template);
    const host = { canvas, disposed: false, onMessage() { return () => {}; }, post() {}, register() { return () => {}; } } as unknown as CanvasDesktopHost;
    cache = new ChatAvatarCache(host); let reads = 0;
    for (let i = 0; i < 50; i++) {
      const surface = doc.createElement('div'); surface.innerHTML = '<div class="conversation-bubble-symbol"><svg></svg></div>'; canvas.append(surface);
      surface.querySelector('.conversation-bubble-symbol')!.getBoundingClientRect = () => { reads++; return { x: -100, y: 0, left: -100, top: 0, right: -76, bottom: 24, width: 24, height: 24, toJSON() {} } as DOMRect; };
      cache.register(`session-${i}`, surface as unknown as HTMLElement);
    }
    jest.advanceTimersByTime(100); expect(reads).toBe(16);
    jest.advanceTimersByTime(300); expect(reads).toBe(50);
    jest.advanceTimersByTime(1000); expect(reads).toBe(50);
    cache.warm(); jest.advanceTimersByTime(100); expect(reads).toBe(66);
  } finally {
    cache?.dispose(); jest.useRealTimers(); globalThis.MutationObserver = previousObserver; view?.close();
  }
});

test('a bubble prewarmed from an emoji or image note contains the destination glyph', () => {
  const previousObserver = globalThis.MutationObserver;
  let view: Window | undefined, cache: ChatAvatarCache | undefined;
  try {
    jest.useFakeTimers(); view = new Window({ url: 'http://localhost/' });
    globalThis.MutationObserver = view.MutationObserver as unknown as typeof MutationObserver;
    const doc = view.document, canvas = doc.createElement('canvas'); doc.body.append(canvas);
    const seat = doc.createElement('div'); seat.className = 'native-conversation-identity-flight';
    seat.innerHTML = '<div class="native-conversation-avatar" style="display:grid;width:24px;height:24px;color:rgb(10,20,30);background-color:rgb(20,30,40)"><span class="native-conversation-identity-tail" style="width:54px;height:36px"></span></div>'; doc.body.append(seat);
    const icon = seat.querySelector('.native-conversation-avatar') as unknown as HTMLElement;
    const surface = doc.createElement('div'); surface.innerHTML = '<div class="conversation-bubble-symbol" style="color:rgb(10,20,30);background-color:rgb(20,30,40)"><svg width="20" height="20"><path d="M1 2"/></svg></div>'; canvas.append(surface);
    surface.querySelector('.conversation-bubble-symbol')!.getBoundingClientRect = () => ({ x: 10, y: 10, left: 10, top: 10, right: 34, bottom: 34, width: 24, height: 24, toJSON() {} }) as DOMRect;
    const listeners = new Set<(message: any) => void>(), messages: any[] = [], captures = new Map<string, { element: HTMLElement; done: () => void }>();
    const host = { canvas, disposed: false, onMessage(fn: (message: any) => void) { listeners.add(fn); return () => listeners.delete(fn); },
      post(message: any) { messages.push(message); }, register(element: HTMLElement, item: { role(): string; captured(): void }) { captures.set(item.role(), { element, done: item.captured }); return () => {}; } } as unknown as CanvasDesktopHost;
    cache = new ChatAvatarCache(host); cache.register('bubble', surface as unknown as HTMLElement);
    for (const markup of ['<span>🙂</span>', '<img alt="note" src="note.png">']) {
      icon.querySelectorAll(':scope > :not(.native-conversation-identity-tail)').forEach(child => child.remove());
      icon.insertAdjacentHTML('beforeend', markup);
      cache.invalidate(); jest.advanceTimersByTime(100);
      const prepared = messages.filter(message => message.kind === 'chat-avatar-prepare').at(-1).id;
      const captured = captures.get('chat-identity')!.element;
      expect(captured.children).toHaveLength(1);
      expect(captured.querySelector('svg')?.outerHTML).toBe('<svg width="17" height="17"><path d="M1 2"></path></svg>');
      expect(captured.querySelector('img, span')).toBeNull();
      captures.get('chat-identity')!.done(); captures.get('chat-tail')!.done();
      for (const listener of listeners) listener({ kind: 'chat-avatar-ready', id: prepared, ok: true });
      icon.querySelectorAll(':scope > :not(.native-conversation-identity-tail)').forEach(child => child.remove());
      icon.insertAdjacentHTML('beforeend', '<svg width="17" height="17"><path d="M1 2"/></svg>');
      expect(cache.take('bubble', icon, `flight-${prepared}`)).toBe(true);
    }
  } finally {
    cache?.dispose(); jest.useRealTimers(); globalThis.MutationObserver = previousObserver; view?.close();
  }
});

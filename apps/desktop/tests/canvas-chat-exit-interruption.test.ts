import { expect, jest, test } from 'bun:test';
import { CHAT_SWITCH_EXIT_MS } from '../../../src/web/desktop/canvas/chat-switch';

test('an interrupted outgoing layout preserves its displayed frame through exit, cancellation and restoration', async () => {
  const previousSelf = (globalThis as any).self, sent: any[] = [], deleted: object[] = [];
  try {
    jest.useFakeTimers();
    let serial = 0, currentFramebuffer: object | null = null, unit = 0, kind = 0;
    const constants = new Map<string, number>(), textures = new Map<number, object | null>();
    const attachments = new Map<object, object>(), screen: Array<{ texture: object | null; kind: number }> = [];
    const value = (name: string) => { if (!constants.has(name)) constants.set(name, constants.size + 10); return constants.get(name)!; };
    const gl = new Proxy({} as Record<string, any>, { get(_target, name: string) {
      if (name === 'getShaderParameter' || name === 'getProgramParameter') return () => true;
      if (name === 'getParameter') return () => 4096;
      if (name === 'getUniformLocation') return (_program: unknown, location: string) => location;
      if (name === 'createTexture') return () => ({ texture: ++serial });
      if (name === 'createFramebuffer') return () => ({ framebuffer: ++serial });
      if (name.startsWith('create')) return () => ({});
      if (name === 'activeTexture') return (next: number) => { unit = next; };
      if (name === 'bindTexture') return (_target: number, texture: object | null) => { textures.set(unit, texture); };
      if (name === 'bindFramebuffer') return (_target: number, framebuffer: object | null) => { currentFramebuffer = framebuffer; };
      if (name === 'framebufferTexture2D') return (_target: number, _attachment: number, _type: number, texture: object) => {
        if (currentFramebuffer) attachments.set(currentFramebuffer, texture);
      };
      if (name === 'deleteTexture') return (texture: object) => { deleted.push(texture); };
      if (name === 'uniform1f') return (location: string, v: number) => { if (location === 'kind') kind = v; };
      if (name === 'drawArrays') return () => { if (!currentFramebuffer) screen.push({ kind, texture: textures.get(value('TEXTURE0')) ?? null }); };
      if (/^[A-Z0-9_]+$/.test(name)) return value(name);
      return () => {};
    } });
    let frame: (() => void) | undefined;
    const worker = { postMessage(message: unknown) { sent.push(message); }, requestAnimationFrame(callback: () => void) { frame = callback; return 1; }, onmessage: undefined as any };
    (globalThis as any).self = worker;
    const module = '../../../src/web/desktop/canvas/presenter.worker.ts?exit-interruption';
    await import(module);
    const send = (data: unknown) => worker.onmessage({ data });
    const tick = (ms: number) => { jest.advanceTimersByTime(ms); screen.length = 0; frame!(); };
    const rect = { x: 0, y: 0, width: 100, height: 100 };
    const image = () => ({ width: 100, height: 100, close() {} });
    send({ kind: 'init', canvas: { getContext: () => gl }, viewport: { width: 100, height: 100, dpr: 1 }, theme: { surface: [1,1,1,1], paper: [1,1,1,1], grid: [0,0,0,1], cardRadius: 16, cardShadow: [], popoverShadow: [], lines: {}, ring: {} }, camera: { x: 0, y: 0, scale: 1 }, reducedMotion: false });
    // Missing composer bounds still draws one complete picture and reports
    // completion. Its frame must survive a subsequent resize or exit.
    send({ kind: 'chat-flight-prepare', id: 'initial-layout' });
    send({ kind: 'surface', id: 'conversation', role: 'chat', flightId: 'initial-layout', flightPrevious: true, rect, image: image() });
    send({ kind: 'chat-transition', id: 'initial-layout', duration: 380 });
    tick(120);
    expect(screen.some(draw => draw.kind === 0)).toBe(true);
    const beforeResize = attachments.size;
    // Resize deletes compositor targets including this frame's backdrop. Save
    // the partial fallback before deletion, even if interrupted before a draw.
    send({ kind: 'viewport', viewport: { width: 101, height: 100, dpr: 1 } });
    expect(attachments.size).toBeGreaterThan(beforeResize);
    const fallback = [...attachments.values()].at(-1);
    expect(deleted).not.toContain(fallback);
    const beforeExit = attachments.size;
    send({ kind: 'chat-exit-begin', id: 'initial-exit', offset: 0 });
    expect(attachments.size).toBe(beforeExit); // the frozen frame is reused
    tick(1);
    expect(screen.some(draw => draw.kind === 0 && draw.texture === fallback)).toBe(true);
    send({ kind: 'chat-exit-cancel', id: 'initial-exit' });
    send({ kind: 'chat-flight-end', id: 'initial-layout' });
    send({ kind: 'surface-clear', id: 'conversation', role: 'chat' });
    send({ kind: 'viewport', viewport: { width: 100, height: 100, dpr: 1 } });
    send({ kind: 'chat-flight-prepare', id: 'settled-layout' });
    send({ kind: 'surface', id: 'conversation', role: 'chat', flightId: 'settled-layout', flightPrevious: true, rect, image: image() });
    send({ kind: 'chat-transition', id: 'settled-layout', duration: 380 });
    tick(400);
    expect(sent.some(message => message.kind === 'chat-transition-end' && message.id === 'settled-layout')).toBe(true);
    send({ kind: 'chat-flight-end', id: 'settled-layout' });
    send({ kind: 'surface-clear', id: 'conversation', role: 'chat' });
    send({ kind: 'chat-flight-prepare', id: 'fresh-layout' });
    send({ kind: 'surface', id: 'conversation', role: 'chat', flightId: 'fresh-layout', flightPrevious: true, rect, image: image() });
    send({ kind: 'chat-transition', id: 'fresh-layout', duration: 380 });
    tick(120);
    const beforeReplacement = attachments.size;
    send({ kind: 'chat-flight-end', id: 'fresh-layout', replacing: true });
    expect(attachments.size).toBeGreaterThan(beforeReplacement);
    const displayed = [...attachments.values()].at(-1);
    send({ kind: 'chat-flight-prepare', id: 'abandoned-layout' });
    send({ kind: 'chat-flight-prepare', id: 'replacement-layout' });
    send({ kind: 'chat-flight-end', id: 'abandoned-layout' });
    send({ kind: 'chat-flight-end', id: 'fresh-layout' }); // late cancellation of replaced owner
    expect(deleted).not.toContain(displayed);
    send({ kind: 'surface', id: 'conversation', role: 'chat', flightId: 'replacement-layout', flightPrevious: true, rect, image: image() });
    send({ kind: 'chat-transition', id: 'replacement-layout', duration: 380 });
    tick(1);
    expect(screen.some(draw => draw.kind === 0 && draw.texture === displayed)).toBe(true);
    tick(1100);
    expect(sent.some(message => message.kind === 'chat-transition-end' && message.id === 'replacement-layout')).toBe(true);
    expect(deleted.filter(texture => texture === displayed)).toHaveLength(1);
    send({ kind: 'chat-flight-prepare', id: 'layout' });
    send({ kind: 'surface', id: 'conversation', role: 'chat', flightId: 'layout', flightPrevious: true, rect, image: image() });
    send({ kind: 'chat-transition', id: 'layout', duration: 380 });
    tick(120); // The previous chat is still the visible half of the slide.
    const outgoing = screen.find(draw => draw.kind === 0)?.texture;
    expect(outgoing).toBeTruthy();

    send({ kind: 'chat-exit-begin', id: 'exit', offset: 12 });
    let carried = [...attachments.values()].at(-1);
    expect(carried).toBeTruthy();
    expect(deleted).not.toContain(carried);
    tick(1);
    expect(screen.some(draw => draw.kind === 0 && draw.texture === carried)).toBe(true);
    // A new exit in the middle of that exit must preserve the frame already
    // shown, rather than restarting from the prior unshifted snapshot.
    tick(CHAT_SWITCH_EXIT_MS / 2);
    const predecessor = carried;
    send({ kind: 'chat-exit-begin', id: 'replacement-exit', offset: 20 });
    carried = [...attachments.values()].at(-1);
    expect(carried).not.toBe(predecessor);
    expect(deleted.filter(texture => texture === predecessor)).toHaveLength(1);
    tick(1);
    expect(screen.some(draw => draw.kind === 0 && draw.texture === carried)).toBe(true);
    tick(400);
    expect(sent.some(message => message.kind === 'chat-exit-end' && message.id === 'replacement-exit')).toBe(true);

    // A replacement can be cancelled before it ever posts prepare. Its stale
    // end must not erase the exit's owned frame or leave that frame stranded.
    send({ kind: 'chat-flight-end', id: 'never-prepared' });
    send({ kind: 'chat-exit-cancel', id: 'old-exit' });
    expect(deleted).not.toContain(carried);
    send({ kind: 'chat-exit-restore', id: 'replacement-exit' });
    tick(700);
    expect(sent.some(message => message.kind === 'chat-switch-rebase' && message.id === 'replacement-exit')).toBe(true);
    expect(sent.some(message => message.kind === 'chat-enter-end' && message.id === 'replacement-exit')).toBe(false);
    tick(1100);
    expect(sent.some(message => message.kind === 'chat-enter-end' && message.id === 'replacement-exit')).toBe(true);
    expect(deleted.filter(texture => texture === carried)).toHaveLength(1);

    // Disposing or cancelling the exit before restoration also releases its
    // owned snapshot once; a stale cancellation must not release the new one.
    send({ kind: 'chat-flight-prepare', id: 'layout-2' });
    send({ kind: 'surface', id: 'conversation', role: 'chat', flightId: 'layout-2', flightPrevious: true, rect, image: image() });
    send({ kind: 'chat-transition', id: 'layout-2', duration: 380 });
    tick(120);
    send({ kind: 'chat-exit-begin', id: 'exit-2', offset: 8 });
    const cancelled = [...attachments.values()].at(-1);
    expect(cancelled).toBeTruthy();
    send({ kind: 'chat-exit-cancel', id: 'exit' });
    expect(deleted).not.toContain(cancelled);
    send({ kind: 'chat-exit-cancel', id: 'exit-2' });
    send({ kind: 'chat-exit-cancel', id: 'exit-2' });
    expect(deleted.filter(texture => texture === cancelled)).toHaveLength(1);

    // A newer exit after the old one has parked must not resurrect its
    // invisible predecessor, even if a staging flight reserved the carry.
    send({ kind: 'chat-flight-prepare', id: 'layout-3' });
    send({ kind: 'surface', id: 'conversation', role: 'chat', flightId: 'layout-3', flightPrevious: true, rect, image: image() });
    send({ kind: 'chat-transition', id: 'layout-3', duration: 380 });
    tick(120);
    send({ kind: 'chat-exit-begin', id: 'exit-3', offset: 8 });
    const parked = [...attachments.values()].at(-1);
    tick(400);
    send({ kind: 'chat-flight-prepare', id: 'abandoned-stage' });
    send({ kind: 'chat-exit-begin', id: 'exit-4', offset: 101 });
    expect(deleted.filter(texture => texture === parked)).toHaveLength(1);
    tick(1);
    expect(screen.some(draw => draw.kind === 0 && draw.texture === parked)).toBe(false);
    expect(sent.filter(message => message.kind === 'error')).toEqual([]);
  } finally { jest.useRealTimers(); (globalThis as any).self = previousSelf; }
});

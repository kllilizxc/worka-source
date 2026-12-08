import { expect, jest, test } from 'bun:test';
import { Window } from 'happy-dom';
import type { CanvasDesktopHost } from '../../../src/web/desktop/canvas/host';
import { presentCanvasArrival } from '../../../src/web/desktop/canvas/chat-arrival-motion';
import { chatArrivalPose, chatArrivalTrajectory } from '../../../src/web/conversation-surface/tag-arrival-trajectory';

test('arrival uses the native capsule and label spring poses and finishes at rest', () => {
  const trajectory = chatArrivalTrajectory(120);
  expect(chatArrivalPose(trajectory, 0)).toEqual({ plane: -120, label: -10, alpha: 0 });
  expect(chatArrivalPose(trajectory, 220)).toEqual({ plane: 0, label: 0, alpha: 1 });
  const middle = chatArrivalPose(trajectory, 90);
  expect(middle.plane).toBeGreaterThan(-120);
  expect(middle.alpha).toBeGreaterThan(0);
  expect(middle.alpha).toBeLessThan(1);
});

test('tag handover waits for both small pictures and then the live chat picture', () => {
  let view: Window | undefined;
  try {
    jest.useFakeTimers();
    view = new Window({ url: 'http://localhost/' });
    let nextFrame: FrameRequestCallback | undefined;
    view.requestAnimationFrame = callback => { nextFrame = callback; return 1; };
    view.cancelAnimationFrame = () => {};
    const doc = view.document, canvas = doc.createElement('canvas'), tag = doc.createElement('button');
    const icon = doc.createElement('span'), label = doc.createElement('span');
    tag.append(icon, label); doc.body.append(canvas, tag);
    const bounds = (x: number, y: number, width: number, height: number) => ({ x, y, left: x, top: y, right: x + width, bottom: y + height, width, height, toJSON() {} }) as DOMRect;
    let tagX = 100;
    tag.getBoundingClientRect = () => bounds(tagX, 200, 160, 32);
    icon.getBoundingClientRect = () => bounds(104, 204, 24, 24);
    label.getBoundingClientRect = () => bounds(136, 204, 110, 24);
    tag.style.visibility = 'visible';
    const captures = new Map<string, () => void>(), listeners = new Set<(message: any) => void>(), messages: any[] = [];
    let washHeld = 0;
    let nextCapture: (() => void) | undefined, finishWash: (() => void) | undefined, captureArrival: string | undefined, retries = 0;
    const host = {
      canvas, disposed: false, holdWashFinish() { washHeld++; return () => { washHeld--; }; },
      register(_element: HTMLElement, surface: { role(): string; captured(): void }) { captures.set(surface.role(), surface.captured); return () => captures.delete(surface.role()); },
      onMessage(listener: (message: any) => void) { listeners.add(listener); return () => listeners.delete(listener); },
      onDispose() { return () => {}; },
      post(message: any) { messages.push(message); },
      afterNextChatCapture(callback: () => void, id?: string) { nextCapture = callback; captureArrival = id; return () => { nextCapture = undefined; }; },
      retryChatCapture() { retries++; return true; },
      afterCurrentChatWash(callback: () => void) { finishWash = callback; return () => { finishWash = undefined; }; },
    } as unknown as CanvasDesktopHost;
    const cancel = presentCanvasArrival(host, tag as unknown as HTMLElement)!;
    expect(tag.style.visibility).toBe('hidden');
    // The tint's handback waits for this tag until it, too, returns to the live chat.
    expect(washHeld).toBe(1);
    captures.get('chat-arrival-plane')!(); captures.get('chat-arrival-plane')!();
    expect(messages).toHaveLength(0);
    const contentCapture = captures.get('chat-arrival-content')!;
    contentCapture();
    expect(messages).toHaveLength(1);
    const id = messages[0].id;
    expect(messages[0]).toMatchObject({ kind: 'chat-arrival', rect: { x: 100, y: 200, width: 160, height: 32 }, circle: { x: 4, y: 4, width: 24, height: 24 } });
    tagX = 120; view.dispatchEvent(new view.Event('resize')); nextFrame!(16);
    expect(messages.at(-1)).toMatchObject({ kind: 'chat-arrival-retarget', id, rect: { x: 120, y: 200 } });
    for (const listener of [...listeners]) listener({ kind: 'chat-arrival-end', id });
    expect(tag.style.visibility).toBe('hidden');
    expect(nextCapture).toBeUndefined();
    expect(washHeld).toBe(1);
    finishWash!();
    expect(washHeld).toBe(0);
    expect(tag.style.visibility).toBe('visible');
    expect(captureArrival).toBe(id);
    expect(messages).toHaveLength(2);
    jest.advanceTimersByTime(1500);
    expect(retries).toBe(2);
    expect(messages.filter(message => message.kind === 'chat-arrival-cancel')).toHaveLength(0);
    nextCapture!();
    expect(messages.at(-1)).toMatchObject({ kind: 'chat-arrival-cancel', id });
    expect(captures.size).toBe(0);
    cancel(); contentCapture();
    expect(messages).toHaveLength(3);
  } finally { jest.useRealTimers(); view?.close(); }
});

test('a failed or replaced arrival restores the native tag and drops any partial picture', () => {
  let view: Window | undefined;
  try {
    jest.useFakeTimers(); view = new Window({ url: 'http://localhost/' });
    const doc = view.document, canvas = doc.createElement('canvas'), tag = doc.createElement('button');
    const icon = doc.createElement('span'), label = doc.createElement('span'); tag.append(icon, label); doc.body.append(canvas, tag);
    const bounds = { x: 0, y: 0, left: 0, top: 0, right: 80, bottom: 24, width: 80, height: 24, toJSON() {} } as DOMRect;
    tag.getBoundingClientRect = icon.getBoundingClientRect = label.getBoundingClientRect = () => bounds;
    const messages: any[] = [];
    const host = { canvas, disposed: false, holdWashFinish: () => () => {}, register() { return () => {}; }, onMessage() { return () => {}; }, onDispose() { return () => {}; }, post(message: any) { messages.push(message); } } as unknown as CanvasDesktopHost;
    presentCanvasArrival(host, tag as unknown as HTMLElement);
    expect(tag.style.visibility).toBe('hidden');
    jest.advanceTimersByTime(750);
    expect(tag.style.visibility).toBe('');
    expect(messages).toMatchObject([{ kind: 'chat-arrival-cancel' }]);
  } finally { jest.useRealTimers(); view?.close(); }
});

test('a stale completion cannot release a newer arrival', () => {
  let view: Window | undefined;
  try {
    jest.useFakeTimers(); view = new Window({ url: 'http://localhost/' });
    const doc = view.document, canvas = doc.createElement('canvas'); doc.body.append(canvas);
    const bounds = { x: 0, y: 0, left: 0, top: 0, right: 80, bottom: 24, width: 80, height: 24, toJSON() {} } as DOMRect;
    const makeTag = () => { const tag = doc.createElement('button'); tag.innerHTML = '<span>i</span><span>label</span>'; doc.body.append(tag);
      tag.getBoundingClientRect = tag.firstElementChild!.getBoundingClientRect = tag.lastElementChild!.getBoundingClientRect = () => bounds; return tag; };
    const first = makeTag(), second = makeTag(), captures = new Map<string, Map<string, () => void>>();
    const listeners = new Set<(message: any) => void>(), messages: any[] = [];
    const host = { canvas, disposed: false, holdWashFinish: () => () => {},
      register(_element: HTMLElement, surface: { id: string; role(): string; captured(): void }) {
        if (!captures.has(surface.id)) captures.set(surface.id, new Map());
        captures.get(surface.id)!.set(surface.role(), surface.captured); return () => captures.get(surface.id)?.delete(surface.role());
      },
      onMessage(listener: (message: any) => void) { listeners.add(listener); return () => listeners.delete(listener); },
      onDispose() { return () => {}; }, post(message: any) { messages.push(message); },
      afterNextChatCapture() { return () => {}; },
    } as unknown as CanvasDesktopHost;
    const cancelFirst = presentCanvasArrival(host, first as unknown as HTMLElement)!;
    const firstId = [...captures.keys()][0]!;
    captures.get(firstId)!.get('chat-arrival-plane')!(); captures.get(firstId)!.get('chat-arrival-content')!();
    cancelFirst();
    const cancelSecond = presentCanvasArrival(host, second as unknown as HTMLElement)!;
    const secondId = [...captures.keys()][1]!;
    captures.get(secondId)!.get('chat-arrival-plane')!(); captures.get(secondId)!.get('chat-arrival-content')!();
    for (const listener of [...listeners]) listener({ kind: 'chat-arrival-end', id: firstId });
    expect(first.style.visibility).toBe(''); expect(second.style.visibility).toBe('hidden');
    expect(messages.filter(message => message.kind === 'chat-arrival-cancel').map(message => message.id)).toEqual([firstId]);
    cancelSecond(); expect(second.style.visibility).toBe('');
  } finally { jest.useRealTimers(); view?.close(); }
});

test('a replacement waits for worker acceptance before releasing its predecessor', () => {
  let view: Window | undefined;
  try {
    jest.useFakeTimers(); view = new Window({ url: 'http://localhost/' });
    const doc = view.document, canvas = doc.createElement('canvas'), tag = doc.createElement('button');
    tag.innerHTML = '<span>i</span><span>label</span>'; doc.body.append(canvas, tag);
    const bounds = { x: 0, y: 0, left: 0, top: 0, right: 80, bottom: 24, width: 80, height: 24, toJSON() {} } as DOMRect;
    tag.getBoundingClientRect = tag.firstElementChild!.getBoundingClientRect = tag.lastElementChild!.getBoundingClientRect = () => bounds;
    const captures = new Map<string, () => void>(), listeners = new Set<(message: any) => void>(), messages: any[] = [];
    let started = 0, rejected = 0;
    const host = { canvas, disposed: false, holdWashFinish: () => () => {},
      register(_element: HTMLElement, surface: { role(): string; captured(): void }) { captures.set(surface.role(), surface.captured); return () => {}; },
      onMessage(listener: (message: any) => void) { listeners.add(listener); return () => listeners.delete(listener); },
      onDispose() { return () => {}; }, post(message: any) { messages.push(message); },
    } as unknown as CanvasDesktopHost;
    presentCanvasArrival(host, tag as unknown as HTMLElement, undefined, () => started++, () => rejected++);
    captures.get('chat-arrival-plane')!(); captures.get('chat-arrival-content')!();
    const id = messages.find(message => message.kind === 'chat-arrival').id;
    expect(started).toBe(0);
    for (const listener of [...listeners]) listener({ kind: 'chat-arrival-rejected', id });
    expect(started).toBe(0); expect(rejected).toBe(1);
    expect(messages.at(-1)).toEqual({ kind: 'chat-arrival-cancel', id });
  } finally { jest.useRealTimers(); view?.close(); }
});

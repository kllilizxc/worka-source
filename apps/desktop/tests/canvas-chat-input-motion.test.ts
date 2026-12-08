import { expect, test } from 'bun:test';
import { CHAT_SWITCH_ENTER_MS, CHAT_SWITCH_EXIT_MS, chatSwitchPose } from '../../../src/web/desktop/canvas/chat-switch';
import { ChatInputMotion } from '../../../src/web/desktop/canvas/chat-input-motion';

test('the native hit target follows the worker clock and keeps its parked pose until replacement', () => {
  let frames: Keyframe[] = [], options: KeyframeAnimationOptions | undefined, canceled = 0;
  const animations: Array<{ startTime: number | null; cancel(): void }> = [];
  const element = { ownerDocument: { defaultView: { performance: { timeOrigin: 5000 } } },
    animate(keyframes: Keyframe[], settings: KeyframeAnimationOptions) {
      frames = keyframes; options = settings;
      const animation = { startTime: null as number | null, cancel() { canceled++; } };
      animations.push(animation); return animation as unknown as Animation;
    } } as unknown as HTMLElement;
  const motion = new ChatInputMotion(element), height = 801;
  motion.exit(5100, 25, height);
  expect(options?.duration).toBe(CHAT_SWITCH_EXIT_MS);
  expect(animations.at(-1)?.startTime).toBe(100);
  expect(frames[0]?.transform).toBe('translateY(25px)');
  expect(frames.at(-1)?.transform).toBe(`translateY(${height}px)`);
  motion.enter(5600, height);
  expect(options?.duration).toBe(CHAT_SWITCH_ENTER_MS);
  expect(animations.at(-1)?.startTime).toBe(600);
  const half = frames[Math.floor(frames.length / 2)]!;
  const value = parseFloat(String(half.transform).slice('translateY('.length));
  expect(value).toBeCloseTo(height * chatSwitchPose(CHAT_SWITCH_EXIT_MS + CHAT_SWITCH_ENTER_MS * Number(half.offset)).offset, 6);
  expect(frames.at(-1)?.transform).toBe('translateY(0px)');
  motion.clear(); expect(canceled).toBe(2);
});

test('the native hover guard is scoped to the active canvas slide', () => {
  const marked: boolean[] = [];
  const frame = { addEventListener() {}, removeEventListener() {}, contentDocument: { documentElement: { toggleAttribute: (_name: string, value: boolean) => marked.push(value) } } };
  const element = { querySelector: () => frame,
    animate: () => ({ cancel() {} }) } as unknown as HTMLElement;
  const motion = new ChatInputMotion(element);
  motion.hold(0); motion.clear();
  expect(marked).toEqual([true, false]);
});

test('a reloaded or replaced iframe is marked only while the slide is active', () => {
  let update: (() => void) | undefined, disconnected = false;
  class Observer { constructor(callback: () => void) { update = callback; } observe() {} disconnect() { disconnected = true; } }
  const makeFrame = () => {
    let listener: (() => void) | undefined;
    const doc = { marked: false };
    return { doc, contentDocument: { documentElement: { toggleAttribute: (_name: string, value: boolean) => { doc.marked = value; } } },
      addEventListener(_type: string, fn: () => void) { listener = fn; }, removeEventListener() { listener = undefined; }, load() { listener?.(); } };
  };
  const first = makeFrame(), second = makeFrame(); let current = first;
  const element = { ownerDocument: { defaultView: { MutationObserver: Observer } }, querySelector: () => current,
    animate: () => ({ cancel() {} }) } as unknown as HTMLElement;
  const motion = new ChatInputMotion(element);
  motion.hold(0); expect(first.doc.marked).toBe(true);
  first.doc.marked = false; first.load(); expect(first.doc.marked).toBe(true);
  current = second; update!(); expect(first.doc.marked).toBe(false); expect(second.doc.marked).toBe(true);
  motion.clear(); expect(second.doc.marked).toBe(false); expect(disconnected).toBe(true);
  second.doc.marked = false; second.load(); expect(second.doc.marked).toBe(false);
});

test('the bubble motion policy is owned until the current transition clears', async () => {
  const { Window } = await import('happy-dom');
  const view = new Window(), board = view.document.createElement('div'), root = view.document.createElement('div');
  board.className = 'desktop-canvas'; board.append(root); view.document.body.append(board);
  const first = new ChatInputMotion(root as unknown as HTMLElement);
  expect(board.hasAttribute('data-chat-transition')).toBe(true);
  const second = new ChatInputMotion(root as unknown as HTMLElement);
  first.clear();
  expect(board.hasAttribute('data-chat-transition')).toBe(true);
  second.clear();
  expect(board.hasAttribute('data-chat-transition')).toBe(false);
  view.close();
});

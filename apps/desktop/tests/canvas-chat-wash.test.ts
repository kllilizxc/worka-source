import { expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import { ComposerTintMotion } from '../../../src/web/conversation-surface/composer-tint';
import type { ComposerButtonTint } from '../../../src/web/conversation-surface/composer-button-tint';
import { ChatWashHandoff, chatWashPose, shiftedChatWash } from '../../../src/web/desktop/canvas/chat-wash';
import { presentCanvasComposerTint } from '../../../src/web/desktop/canvas/composer-wash';
import type { CanvasDesktopHost } from '../../../src/web/desktop/canvas/host';

test('the wash and compact material follow the chat during a slide', () => {
  const source = { kind: 'start' as const, id: 'wash', rect: { x: 10, y: 20, width: 40, height: 30 },
    center: { x: 15, y: 25 }, waveRect: { x: 8, y: 18, width: 44, height: 34 },
    from: [0, 0, 0, 0] as const, to: [1, 0, 0, .1] as const, duration: 300, radius: 10,
    material: { base: [0, 0, 0, 0] as const, glass: [0, 0, 0, 0] as const,
      peek: { rect: { x: 5, y: 12, width: 50, height: 40 }, color: [0, 0, 0, 0] as const, opacity: 1 } } };
  const moved = shiftedChatWash(source, 80);
  expect([moved.rect.y, moved.center.y, moved.waveRect!.y, moved.material!.peek!.rect.y]).toEqual([100, 105, 98, 92]);
  expect(source.rect.y).toBe(20);
});

test('canvas tint commits the live composer and button without starting DOM animations', () => {
  const previousWindow = globalThis.window, previousStyle = globalThis.getComputedStyle;
  const view = new Window({ url: 'http://localhost/' });
  try {
    globalThis.window = view as unknown as typeof window;
    globalThis.getComputedStyle = view.getComputedStyle.bind(view) as typeof getComputedStyle;
    const panel = view.document.createElement('div');
    const stylesheet = view.document.createElement('style'); stylesheet.textContent = '.native-conversation-composer-tint { background-color: var(--native-tint-accent); }'; view.document.head.append(stylesheet);
    panel.innerHTML = '<div class="native-conversation-composer-face"><div class="native-conversation-composer-tint"></div><div class="native-conversation-composer-tint" data-tint-wave></div></div>';
    const icon = view.document.createElement('div'); panel.append(icon); view.document.body.append(panel);
    let commits = 0, sweeps = 0, presentations = 0, cancelled = 0;
    const button = { commit: () => commits++, sweep: () => sweeps++ } as unknown as ComposerButtonTint;
    const motion = new ComposerTintMotion(button);
    motion.present = (_icon, tint, duration) => {
      presentations++;
      expect(tint.style.opacity).toBe('1');
      expect(duration).toBe(280);
      return () => cancelled++;
    };
    motion.sync(panel as unknown as HTMLElement, 'rgb(20, 30, 40)');
    motion.hold(panel as unknown as HTMLElement);
    motion.sync(panel as unknown as HTMLElement, 'rgb(50, 60, 70)');
    motion.land(icon as unknown as HTMLElement);
    expect(presentations).toBe(1);
    expect(sweeps).toBe(0);
    expect(commits).toBe(2);
    expect(panel.querySelector('.native-conversation-tint-disc')!.getAnimations()).toHaveLength(0);
    motion.sync(panel as unknown as HTMLElement, 'rgb(50, 60, 70)');
    expect(cancelled).toBe(0);
    motion.hold(panel as unknown as HTMLElement);
    expect(cancelled).toBe(1);
    motion.land(icon as unknown as HTMLElement);
    motion.sync(panel as unknown as HTMLElement, 'rgb(80, 90, 100)');
    expect(cancelled).toBe(2);
  } finally {
    globalThis.window = previousWindow; globalThis.getComputedStyle = previousStyle; view.close();
  }
});

test('a theme change cancels a wave even when the accent token stays the same', () => {
  const previousWindow = globalThis.window, previousStyle = globalThis.getComputedStyle;
  const view = new Window({ url: 'http://localhost/' });
  try {
    globalThis.window = view as unknown as typeof window;
    globalThis.getComputedStyle = view.getComputedStyle.bind(view) as typeof getComputedStyle;
    const panel = view.document.createElement('div');
    const stylesheet = view.document.createElement('style'); stylesheet.textContent = '.native-conversation-composer-tint { background-color: var(--native-tint-accent); }'; view.document.head.append(stylesheet);
    panel.innerHTML = '<div class="native-conversation-composer-face"><div class="native-conversation-composer-tint"></div><div class="native-conversation-composer-tint" data-tint-wave></div></div><div class="mark"></div>';
    panel.style.setProperty('--test-accent', 'rgb(20, 30, 40)'); view.document.body.append(panel);
    const motion = new ComposerTintMotion(), icon = panel.querySelector('.mark')!;
    let cancelled = 0;
    motion.present = () => () => cancelled++;
    motion.sync(panel as unknown as HTMLElement, 'var(--test-accent)');
    motion.land(icon as unknown as HTMLElement);
    motion.sync(panel as unknown as HTMLElement, 'var(--test-accent)');
    expect(cancelled).toBe(0);
    panel.style.setProperty('--test-accent', 'rgb(50, 60, 70)');
    motion.sync(panel as unknown as HTMLElement, 'var(--test-accent)');
    expect(cancelled).toBe(1);
  } finally { globalThis.window = previousWindow; globalThis.getComputedStyle = previousStyle; view.close(); }
});

test('a held old tint survives sync and still notices a changed theme target', () => {
  const previousWindow = globalThis.window, previousStyle = globalThis.getComputedStyle;
  const view = new Window({ url: 'http://localhost/' });
  try {
    globalThis.window = view as unknown as typeof window;
    globalThis.getComputedStyle = view.getComputedStyle.bind(view) as typeof getComputedStyle;
    const panel = view.document.createElement('div'), style = view.document.createElement('style');
    style.textContent = '.native-conversation-composer-tint { background-color: var(--native-tint-accent); }'; view.document.head.append(style);
    panel.innerHTML = '<div class="native-conversation-composer-face"><div class="native-conversation-composer-tint"></div><div class="native-conversation-composer-tint" data-tint-wave></div></div><div class="mark"></div>';
    panel.style.setProperty('--test-accent', 'rgb(20, 30, 40)'); view.document.body.append(panel);
    const motion = new ComposerTintMotion(), tint = panel.querySelector<HTMLElement>('.native-conversation-composer-tint')!, icon = panel.querySelector('.mark')!;
    let cancelled = 0;
    motion.present = (_icon, held) => { held.style.setProperty('background-color', 'rgb(1, 2, 3)', 'important'); return () => { cancelled++; held.style.removeProperty('background-color'); }; };
    motion.sync(panel as unknown as HTMLElement, 'var(--test-accent)'); motion.land(icon as unknown as HTMLElement);
    const writes = new view.MutationObserver(() => {}); writes.observe(tint, { attributes: true, attributeFilter: ['style'] });
    motion.sync(panel as unknown as HTMLElement, 'var(--test-accent)');
    expect(writes.takeRecords()).toHaveLength(0); writes.disconnect();
    expect(cancelled).toBe(0); expect(tint.style.backgroundColor).toBe('rgb(1, 2, 3)');
    panel.style.setProperty('--test-accent', 'rgb(50, 60, 70)');
    motion.sync(panel as unknown as HTMLElement, 'var(--test-accent)');
    expect(cancelled).toBe(1); expect(tint.style.backgroundColor).toBe('');
  } finally { globalThis.window = previousWindow; globalThis.getComputedStyle = previousStyle; view.close(); }
});

test('a completed presenter wash releases its cancellation callback', () => {
  const previousWindow = globalThis.window, previousStyle = globalThis.getComputedStyle;
  const view = new Window({ url: 'http://localhost/' });
  try {
    globalThis.window = view as unknown as typeof window;
    globalThis.getComputedStyle = view.getComputedStyle.bind(view) as typeof getComputedStyle;
    const panel = view.document.createElement('div');
    panel.innerHTML = '<div class="native-conversation-composer-face"><div class="native-conversation-composer-tint"></div><div class="native-conversation-composer-tint" data-tint-wave></div></div><div class="mark"></div>';
    view.document.body.append(panel);
    const motion = new ComposerTintMotion(), icon = panel.querySelector('.mark')!;
    let complete: (() => void) | undefined, cancelled = 0;
    motion.present = (_icon, _tint, _duration, _from, done) => { complete = done; return () => cancelled++; };
    motion.sync(panel as unknown as HTMLElement, 'red'); motion.land(icon as unknown as HTMLElement);
    complete?.(); motion.sync(panel as unknown as HTMLElement, 'blue'); motion.cancel();
    expect(cancelled).toBe(0);
  } finally { globalThis.window = previousWindow; globalThis.getComputedStyle = previousStyle; view.close(); }
});

function attachComposerMaterial(panel: HTMLElement, glassStyle = 'opacity:1', tintStyle = 'opacity:1;background:rgb(100,30,20)') {
  const material = panel.ownerDocument.createElement('div');
  material.className = 'native-conversation-composer-material';
  material.innerHTML = `<div class="native-conversation-composer-plate" style="${glassStyle}"></div><div class="native-conversation-composer-plate" style="${glassStyle}"></div><div class="native-conversation-composer-face" style="${glassStyle}"><div class="native-conversation-composer-tint" style="${tintStyle}"></div></div>`;
  panel.prepend(material);
  const plates = Array.from(material.querySelectorAll<HTMLElement>('.native-conversation-composer-plate'));
  const face = material.querySelector<HTMLElement>('.native-conversation-composer-face')!;
  const tint = material.querySelector<HTMLElement>('.native-conversation-composer-tint')!;
  const setRect = (fn: () => DOMRect) => {
    material.getBoundingClientRect = fn;
    face.getBoundingClientRect = fn;
    for (const plate of plates) plate.getBoundingClientRect = fn;
  };
  return { material, glass: face, tint, setRect };
}

test('a wash exchanges the native tint with its worker underlay on matching captures', async () => {
  const previousStyle = globalThis.getComputedStyle;
  const view = new Window({ url: 'http://localhost/' });
  let cancel: (() => void) | undefined;
  try {
    globalThis.getComputedStyle = view.getComputedStyle.bind(view) as typeof getComputedStyle;
    const panel = view.document.createElement('div'); panel.className = 'native-conversation-popover';
    panel.innerHTML = '<div class="mark"></div>';
    const { tint, setRect } = attachComposerMaterial(panel as unknown as HTMLElement, 'border-radius:20px; opacity:1', 'background:rgb(100, 30, 20)');
    view.document.body.append(panel);
    const icon = panel.querySelector('.mark')!;
    let x = 20;
    const rect = (left: number, top: number, width: number, height: number) => ({ x: left, y: top, left, top, right: left + width, bottom: top + height, width, height, toJSON() {} }) as DOMRect;
    setRect(() => rect(x, 100, 500, 56));
    icon.getBoundingClientRect = () => rect(x + 10, 110, 24, 24);
    const messages: any[] = [], actions: { action: any; captured: () => void }[] = [];
    let listener: ((message: any) => void) | undefined, completed = 0;
    const host = { disposed: false, post: (message: any) => messages.push(message),
      onMessage(fn: typeof listener) { listener = fn; return () => { listener = undefined; }; }, onDispose() { return () => {}; },
      stageChatWash(action: any, captured: () => void) { actions.push({ action, captured }); return () => {}; },
    } as unknown as CanvasDesktopHost;
    (tint as HTMLElement).style.opacity = '1';
    cancel = presentCanvasComposerTint(host, 'w1', icon as unknown as HTMLElement, tint as unknown as HTMLElement, 280,
      { color: 'rgba(20, 30, 40, 0.5)', opacity: .5 }, () => completed++);
    expect((tint as HTMLElement).style.opacity).toBe('0.5');
    expect((tint as HTMLElement).style.backgroundColor).toBe('rgba(20, 30, 40, 0.5)');
    expect(actions[0]!.action).toMatchObject({ kind: 'start', id: 'w1', rect: { x: 20 }, center: { x: 42 }, from: [20 / 255, 30 / 255, 40 / 255, .25] });
    actions[0]!.captured();
    x = 35;
    view.dispatchEvent(new view.Event('resize'));
    await new Promise(resolve => setTimeout(resolve, 40));
    expect(messages.at(-1)).toMatchObject({ kind: 'chat-wash-geometry', id: 'w1', rect: { x: 35 }, center: { x: 57 } });
    listener?.({ kind: 'chat-wash-end', id: 'w1' });
    expect((tint as HTMLElement).style.opacity).toBe('1');
    expect(actions[1]!.action).toEqual({ kind: 'finish', id: 'w1' });
    expect(completed).toBe(0); // The worker holds its underlay until this capture arrives.
    actions[1]!.captured();
    expect(completed).toBe(0); // A staged picture may still be waiting for activation.
    listener?.({ kind: 'chat-wash-cleared', id: 'w1' });
    expect(completed).toBe(1);
    cancel?.(); cancel?.();
    expect(messages.filter(message => message.kind === 'chat-wash-cancel')).toHaveLength(0);
  } finally {
    cancel?.(); globalThis.getComputedStyle = previousStyle; view.close();
  }
});

test('a failed earlier wash cannot uncover the tint owned by its replacement', () => {
  const previousStyle = globalThis.getComputedStyle, view = new Window({ url: 'http://localhost/' });
  try {
    globalThis.getComputedStyle = view.getComputedStyle.bind(view) as typeof getComputedStyle;
    const panel = view.document.createElement('div'); panel.className = 'native-conversation-popover';
    panel.innerHTML = '<div class="mark"></div>';
    const { tint, setRect } = attachComposerMaterial(panel as unknown as HTMLElement);
    view.document.body.append(panel);
    const icon = panel.querySelector('.mark')!;
    const rect = { x: 0, y: 0, left: 0, top: 0, right: 100, bottom: 40, width: 100, height: 40, toJSON() {} } as DOMRect;
    setRect(() => rect); icon.getBoundingClientRect = () => rect;
    const failures: (() => void)[] = [];
    const host = { disposed: false, post() {}, onMessage() { return () => {}; }, onDispose() { return () => {}; },
      stageChatWash(_action: unknown, _captured: () => void, failed: () => void) { failures.push(failed); return () => {}; },
    } as unknown as CanvasDesktopHost;
    const old = presentCanvasComposerTint(host, 'old', icon as unknown as HTMLElement, tint as unknown as HTMLElement, 280, { color: 'red', opacity: 1 }, () => {});
    const next = presentCanvasComposerTint(host, 'next', icon as unknown as HTMLElement, tint as unknown as HTMLElement, 280, { color: 'red', opacity: 1 }, () => {});
    failures[0]!();
    expect(tint.style.opacity).toBe('1'); expect(tint.style.getPropertyPriority('opacity')).toBe('important');
    expect(tint.style.backgroundColor).toBe('red');
    old?.(); next?.(); failures.at(-1)!();
    expect(tint.style.opacity).toBe('1'); expect(tint.style.getPropertyPriority('opacity')).toBe('');
    expect(tint.style.backgroundColor).toBe('rgb(100, 30, 20)');
  } finally { globalThis.getComputedStyle = previousStyle; void view.close(); }
});

test('expanded wash restores its borrowed material when replaced or capture fails', () => {
  const previousStyle = globalThis.getComputedStyle, view = new Window({ url: 'http://localhost/' });
  try {
    globalThis.getComputedStyle = view.getComputedStyle.bind(view) as typeof getComputedStyle;
    const panel = view.document.createElement('div'); panel.className = 'native-conversation-popover'; panel.dataset.presentation = 'expanded';
    panel.innerHTML = '<div class="native-conversation-dome" style="background-color:white;opacity:1"></div><div class="native-conversation-halo" style="opacity:1"></div><div class="mark"></div>';
    const { glass, tint, setRect } = attachComposerMaterial(panel as unknown as HTMLElement, 'opacity:1;background:rgba(255,255,255,.6)');
    view.document.body.append(panel);
    const dome = panel.querySelector<HTMLElement>('.native-conversation-dome')!, halo = panel.querySelector<HTMLElement>('.native-conversation-halo')!;
    const icon = panel.querySelector<HTMLElement>('.mark')!;
    const rect = { x: 0, y: 0, left: 0, top: 0, right: 100, bottom: 40, width: 100, height: 40, toJSON() {} } as DOMRect;
    setRect(() => rect);
    dome.getBoundingClientRect = halo.getBoundingClientRect = icon.getBoundingClientRect = () => rect;
    const failures: (() => void)[] = [], actions: any[] = [];
    const host = { disposed: false, canvas: { dataset: {} }, post() {}, onMessage() { return () => {}; }, onDispose() { return () => {}; },
      stageChatWash(action: unknown, _captured: () => void, failed: () => void) { actions.push(action); failures.push(failed); return () => {}; },
    } as unknown as CanvasDesktopHost;
    const old = presentCanvasComposerTint(host, 'old', icon as unknown as HTMLElement, tint as unknown as HTMLElement, 280, { color: 'red', opacity: 1 }, () => {});
    expect(actions[0].material).toBeDefined();
    expect(dome.style.getPropertyValue('mask-composite')).toBe('subtract');
    expect(glass.style.backgroundColor).toBe('transparent');
    expect(panel.querySelectorAll('.native-conversation-halo')).toHaveLength(2);
    panel.dataset.presentation = 'peek';
    const next = presentCanvasComposerTint(host, 'next', icon as unknown as HTMLElement, tint as unknown as HTMLElement, 280, { color: 'red', opacity: 1 }, () => {});
    expect(actions[1].material).toBeDefined();
    expect(dome.style.getPropertyValue('mask-composite')).toBe('subtract');
    expect(glass.style.backgroundColor).toBe('transparent');
    expect(panel.querySelectorAll('.native-conversation-halo')).toHaveLength(2);
    failures[0]!(); expect(tint.style.opacity).toBe('0');
    next?.(); failures.at(-1)!(); old?.();
    expect(tint.style.getPropertyPriority('opacity')).toBe('');
    panel.dataset.presentation = 'expanded';
    (host.canvas as any).dataset.glass = 'liquid';
    const liquid = presentCanvasComposerTint(host, 'liquid', icon as unknown as HTMLElement, tint as unknown as HTMLElement, 280, { color: 'red', opacity: 1 }, () => {});
    expect(actions.at(-1).material).toBeDefined();
    liquid?.(); failures.at(-1)!();
    expect(panel.querySelectorAll('.native-conversation-halo')).toHaveLength(1);
    expect(dome.style.getPropertyValue('mask-composite')).toBe('');
  } finally { globalThis.getComputedStyle = previousStyle; view.close(); }
});

for (const [material, property, value] of [
  ['gradient', 'background-image', 'linear-gradient(white, black)'],
  ['blurred', 'backdrop-filter', 'blur(8px)'],
  ['prefixed blur', '-webkit-backdrop-filter', 'blur(8px)'],
] as const) test.each(['preview', 'peek', 'expanded'])(`${material} Home material stays captured during the %s tint wash`, presentation => {
  const previousStyle = globalThis.getComputedStyle, view = new Window({ url: 'http://localhost/' });
  let fail: (() => void) | undefined;
  try {
    globalThis.getComputedStyle = view.getComputedStyle.bind(view) as typeof getComputedStyle;
    const panel = view.document.createElement('div'); panel.className = 'native-conversation-popover';
    panel.dataset.mascot = ''; panel.dataset.presentation = presentation;
    panel.innerHTML = '<div class="native-conversation-dome" style="background-color:white"></div><div class="native-conversation-peek-glass" style="background:rgba(255,255,255,.88);mask-image:radial-gradient(black,transparent)"></div><div class="native-conversation-halo" style="opacity:1"></div><div class="mark"></div>';
    const { material: composer, glass, tint, setRect } = attachComposerMaterial(panel as unknown as HTMLElement,
      'opacity:1;background:rgba(255,255,255,.6);backdrop-filter:blur(16px)');
    view.document.body.append(panel);
    const dome = panel.querySelector<HTMLElement>('.native-conversation-dome')!, peek = panel.querySelector<HTMLElement>('.native-conversation-peek-glass')!;
    const halo = panel.querySelector<HTMLElement>('.native-conversation-halo')!, icon = panel.querySelector<HTMLElement>('.mark')!;
    dome.style.opacity = presentation === 'expanded' ? '1' : '0';
    dome.style.setProperty(property, value);
    if (property === '-webkit-backdrop-filter') {
      // happy-dom omits this vendor property; expose the browser's computed value.
      const getStyle = view.getComputedStyle.bind(view);
      view.getComputedStyle = node => {
        const style = getStyle(node);
        return node.classList.contains('native-conversation-dome') ? new Proxy(style, { get(target, key) {
          return key === 'getPropertyValue' ? (name: string) => name === property ? value : target.getPropertyValue(name) : Reflect.get(target, key);
        } }) : style;
      };
    }
    const rect = { x: 0, y: 0, left: 0, top: 0, right: 100, bottom: 40, width: 100, height: 40, toJSON() {} } as DOMRect;
    setRect(() => rect); dome.getBoundingClientRect = peek.getBoundingClientRect = halo.getBoundingClientRect = icon.getBoundingClientRect = () => rect;
    const surfaces = [dome, peek, halo, glass, ...composer.querySelectorAll<HTMLElement>('.native-conversation-composer-plate')];
    const originalStyles = surfaces.map(node => node.style.cssText), originalTint = tint.style.cssText;
    const actions: any[] = [];
    let listener: ((message: any) => void) | undefined, completed = 0;
    const host = { disposed: false, post() {}, onDispose() { return () => {}; },
      onMessage(fn: typeof listener) { listener = fn; return () => { listener = undefined; }; },
      stageChatWash(action: unknown, _captured: () => void, failed: () => void) { actions.push(action); fail = failed; return () => {}; },
    } as unknown as CanvasDesktopHost;
    presentCanvasComposerTint(host, 'home', icon as unknown as HTMLElement, tint, 280, { color: 'rgb(20, 30, 40)', opacity: .5 }, () => completed++);
    expect(actions[0]).toMatchObject({ kind: 'start', id: 'home', duration: 280 });
    expect(actions[0].material).toBeUndefined();
    expect(surfaces.map(node => node.style.cssText)).toEqual(originalStyles);
    expect(panel.querySelectorAll('.native-conversation-halo')).toHaveLength(1);
    expect(tint.style.opacity).toBe('0.5'); expect(tint.style.backgroundColor).toBe('rgb(20, 30, 40)');
    listener?.({ kind: 'chat-wash-end', id: 'home' });
    expect(actions[1]).toEqual({ kind: 'finish', id: 'home' });
    expect(tint.style.cssText).toBe(originalTint);
    expect(surfaces.map(node => node.style.cssText)).toEqual(originalStyles);
    listener?.({ kind: 'chat-wash-cleared', id: 'home' });
    expect(completed).toBe(1);
  } finally { fail?.(); globalThis.getComputedStyle = previousStyle; view.close(); }
});

test.each([false, true])('changing expanded blur from %s restores the live material before handing over', async enabled => {
  const previousStyle = globalThis.getComputedStyle, view = new Window({ url: 'http://localhost/' });
  let fail: (() => void) | undefined;
  try {
    globalThis.getComputedStyle = view.getComputedStyle.bind(view) as typeof getComputedStyle;
    const style = view.document.createElement('style');
    style.textContent = '[data-mascot-expanded-blur="true"] .native-conversation-dome { background-image:linear-gradient(white,transparent); }';
    view.document.head.append(style);
    const panel = view.document.createElement('div'); panel.className = 'native-conversation-popover';
    panel.dataset.mascot = ''; panel.dataset.presentation = 'expanded'; panel.dataset.mascotExpandedBlur = String(enabled);
    panel.innerHTML = '<div class="native-conversation-dome" style="background-color:white;opacity:1"></div><div class="native-conversation-halo" style="opacity:1"></div><div class="mark"></div>';
    const { material: composer, glass, tint, setRect } = attachComposerMaterial(panel as unknown as HTMLElement, 'opacity:1;background:white', 'opacity:1;background:blue');
    view.document.body.append(panel);
    const dome = panel.querySelector<HTMLElement>('.native-conversation-dome')!, halo = panel.querySelector<HTMLElement>('.native-conversation-halo')!;
    const icon = panel.querySelector<HTMLElement>('.mark')!;
    const rect = { x: 0, y: 0, left: 0, top: 0, right: 100, bottom: 40, width: 100, height: 40, toJSON() {} } as DOMRect;
    setRect(() => rect); dome.getBoundingClientRect = halo.getBoundingClientRect = icon.getBoundingClientRect = () => rect;
    const surfaces = [dome, halo, glass, tint, ...composer.querySelectorAll<HTMLElement>('.native-conversation-composer-plate')];
    const originalStyles = surfaces.map(node => node.style.cssText), actions: any[] = [];
    let listener: ((message: any) => void) | undefined;
    const host = { disposed: false, post() {}, onDispose() { return () => {}; },
      onMessage(fn: typeof listener) { listener = fn; return () => { listener = undefined; }; },
      stageChatWash(action: unknown, _captured: () => void, failed: () => void) { actions.push(action); fail = failed; return () => {}; },
    } as unknown as CanvasDesktopHost;
    presentCanvasComposerTint(host, 'toggle', icon as unknown as HTMLElement, tint, 280, { color: 'red', opacity: 1 }, () => {});
    expect(Boolean(actions[0].material)).toBe(!enabled);
    // Only the preference attribute changes; its CSS changes the live material.
    panel.dataset.mascotExpandedBlur = String(!enabled);
    await new Promise(resolve => setTimeout(resolve, 40));
    expect(actions.at(-1)).toEqual({ kind: 'finish', id: 'toggle', immediate: true });
    expect(surfaces.map(node => node.style.cssText)).toEqual(originalStyles);
    expect(panel.querySelectorAll('.native-conversation-halo')).toHaveLength(1);
    listener?.({ kind: 'chat-wash-cleared', id: 'toggle' });
  } finally { fail?.(); globalThis.getComputedStyle = previousStyle; view.close(); }
});

test('composer geometry changes restore the borrowed material before handing over', async () => {
  const previousStyle = globalThis.getComputedStyle, view = new Window({ url: 'http://localhost/' });
  try {
    globalThis.getComputedStyle = view.getComputedStyle.bind(view) as typeof getComputedStyle;
    const panel = view.document.createElement('div'); panel.className = 'native-conversation-popover'; panel.dataset.presentation = 'expanded';
    panel.innerHTML = '<div class="native-conversation-dome" style="background-color:white;opacity:1"></div><div class="mark"></div>';
    const { glass, tint, setRect } = attachComposerMaterial(panel as unknown as HTMLElement, 'opacity:1;background:white', 'opacity:1;background:red');
    view.document.body.append(panel);
    const dome = panel.querySelector<HTMLElement>('.native-conversation-dome')!;
    const icon = panel.querySelector<HTMLElement>('.mark')!;
    let x = 0;
    const rect = () => ({ x, y: 0, left: x, top: 0, right: x + 100, bottom: 40, width: 100, height: 40, toJSON() {} }) as DOMRect;
    setRect(rect);
    dome.getBoundingClientRect = icon.getBoundingClientRect = rect;
    const actions: any[] = [];
    const host = { disposed: false, canvas: { dataset: {} }, post() {}, onMessage() { return () => {}; }, onDispose() { return () => {}; },
      stageChatWash(action: unknown) { actions.push(action); return () => {}; },
    } as unknown as CanvasDesktopHost;
    const cancel = presentCanvasComposerTint(host, 'one', icon as unknown as HTMLElement, tint as unknown as HTMLElement, 280, { color: 'red', opacity: 1 }, () => {});
    expect(dome.style.getPropertyValue('mask-composite')).toBe('subtract');
    x = 10; view.dispatchEvent(new view.Event('resize'));
    await new Promise(resolve => setTimeout(resolve, 40));
    expect(actions.at(-1)).toEqual({ kind: 'finish', id: 'one', immediate: true });
    expect(dome.style.getPropertyValue('mask-composite')).toBe('');
    expect(glass.style.backgroundColor).toBe('white');
    cancel?.();
  } finally { globalThis.getComputedStyle = previousStyle; view.close(); }
});

test('preview and peek washes borrow the compact material and restore it on cancellation', () => {
  const previousStyle = globalThis.getComputedStyle, view = new Window({ url: 'http://localhost/' });
  try {
    globalThis.getComputedStyle = view.getComputedStyle.bind(view) as typeof getComputedStyle;
    const panel = view.document.createElement('div'); panel.className = 'native-conversation-popover'; panel.dataset.presentation = 'preview';
    panel.innerHTML = '<div class="native-conversation-peek-glass" style="opacity:0;background:rgba(255,255,255,.88);mask-image:radial-gradient(black,transparent)"></div><div class="native-conversation-dome" style="opacity:0"></div><div class="native-conversation-halo" style="opacity:0"></div><div class="mark"></div>';
    const { glass, tint, setRect } = attachComposerMaterial(panel as unknown as HTMLElement, 'opacity:1;background:rgba(255,255,255,.6)', 'opacity:1;background:red');
    view.document.body.append(panel);
    const peek = panel.querySelector<HTMLElement>('.native-conversation-peek-glass')!, dome = panel.querySelector<HTMLElement>('.native-conversation-dome')!;
    const icon = panel.querySelector<HTMLElement>('.mark')!;
    const rect = { x: 10, y: 20, left: 10, top: 20, right: 110, bottom: 60, width: 100, height: 40, toJSON() {} } as DOMRect;
    setRect(() => rect);
    dome.getBoundingClientRect = peek.getBoundingClientRect = icon.getBoundingClientRect = () => rect;
    const actions: any[] = [], failures: (() => void)[] = [];
    const host = { disposed: false, canvas: { dataset: {} }, post() {}, onMessage() { return () => {}; }, onDispose() { return () => {}; },
      stageChatWash(action: unknown, _captured: () => void, failed: () => void) { actions.push(action); failures.push(failed); return () => {}; },
    } as unknown as CanvasDesktopHost;
    const first = presentCanvasComposerTint(host, 'preview', icon as unknown as HTMLElement, tint as unknown as HTMLElement, 280, { color: 'red', opacity: 1 }, () => {});
    expect(actions[0].material).toMatchObject({ backdrop: true, base: [0, 0, 0, 0] });
    expect(glass.style.backgroundColor).toBe('transparent');
    panel.dataset.presentation = 'peek'; peek.style.opacity = '1';
    const next = presentCanvasComposerTint(host, 'peek', icon as unknown as HTMLElement, tint as unknown as HTMLElement, 280, { color: 'red', opacity: 1 }, () => {});
    expect(actions[1].material.peek).toMatchObject({ opacity: 1, rect: { x: 10, y: 20, width: 100, height: 40 } });
    expect(peek.style.getPropertyValue('mask-composite')).toBe('subtract');
    failures[0]!(); expect(glass.style.backgroundColor).toBe('transparent');
    failures[1]!(); first?.(); next?.();
    expect(peek.style.getPropertyValue('mask-composite')).toBe('');
    expect(peek.style.maskImage).toBe('radial-gradient(black,transparent)');
    expect(glass.style.backgroundColor).toBe('rgba(255, 255, 255, .6)');
  } finally { globalThis.getComputedStyle = previousStyle; view.close(); }
});

test('a partially revealed dome and peek update their shared material without exposing the live tint', async () => {
  const previousStyle = globalThis.getComputedStyle, view = new Window({ url: 'http://localhost/' });
  try {
    globalThis.getComputedStyle = view.getComputedStyle.bind(view) as typeof getComputedStyle;
    const panel = view.document.createElement('div'); panel.className = 'native-conversation-popover'; panel.dataset.presentation = 'peek';
    panel.innerHTML = '<div class="native-conversation-dome" style="opacity:.4;background-color:rgb(20,30,40)"></div><div class="native-conversation-peek-glass" style="opacity:.3;background:rgb(30,40,50);mask-image:radial-gradient(black,transparent)"></div><div class="native-conversation-halo" style="opacity:.5"></div><div class="mark"></div>';
    const { tint, setRect } = attachComposerMaterial(panel as unknown as HTMLElement, 'opacity:1;background:rgba(255,255,255,.6)', 'opacity:1;background:red');
    view.document.body.append(panel);
    const dome = panel.querySelector<HTMLElement>('.native-conversation-dome')!, peek = panel.querySelector<HTMLElement>('.native-conversation-peek-glass')!, halo = panel.querySelector<HTMLElement>('.native-conversation-halo')!, icon = panel.querySelector<HTMLElement>('.mark')!;
    const rect = { x: 10, y: 20, left: 10, top: 20, right: 110, bottom: 60, width: 100, height: 40, toJSON() {} } as DOMRect;
    setRect(() => rect);
    dome.getBoundingClientRect = icon.getBoundingClientRect = () => rect;
    let peekX = 10, haloX = 10;
    peek.getBoundingClientRect = () => ({ ...rect, x: peekX, left: peekX, right: peekX + rect.width }) as DOMRect;
    halo.getBoundingClientRect = () => ({ ...rect, x: haloX, left: haloX, right: haloX + rect.width }) as DOMRect;
    const observed = new Set<Element>();
    view.ResizeObserver = class { observe(element: Element) { observed.add(element); } unobserve() {} disconnect() {} } as unknown as typeof view.ResizeObserver;
    const actions: any[] = [], messages: any[] = [];
    const host = { disposed: false, canvas: { dataset: {} }, post(message: unknown) { messages.push(message); }, onMessage() { return () => {}; }, onDispose() { return () => {}; }, stageChatWash(action: unknown) { actions.push(action); return () => {}; } } as unknown as CanvasDesktopHost;
    const cancel = presentCanvasComposerTint(host, 'partial', icon as unknown as HTMLElement, tint as unknown as HTMLElement, 280, { color: 'red', opacity: 1 }, () => {});
    expect(actions[0].material.base[3]).toBeCloseTo(.4); expect(actions[0].material.peek.opacity).toBeCloseTo(.3);
    expect(observed.has(peek as unknown as Element)).toBe(true); expect(observed.has(halo as unknown as Element)).toBe(true);
    dome.style.opacity = '.6'; peek.style.opacity = '.2';
    await new Promise(resolve => setTimeout(resolve, 40));
    expect(messages.at(-1).material.base[3]).toBeCloseTo(.6); expect(messages.at(-1).material.peek.opacity).toBeCloseTo(.2);
    expect(actions[0].material.base[3]).toBeCloseTo(.6); expect(actions[0].material.peek.opacity).toBeCloseTo(.2);
    expect(tint.style.opacity).toBe('0');
    // A backdrop can move independently of the seat; its old local hole must
    // never remain visible while the real material changes position.
    peekX = 20; view.dispatchEvent(new view.Event('resize'));
    await new Promise(resolve => setTimeout(resolve, 40));
    expect(actions.at(-1)).toEqual({ kind: 'finish', id: 'partial', immediate: true });
    expect(dome.style.maskComposite).toBe(''); expect(peek.style.maskComposite).toBe(''); cancel?.();
    peekX = 10;
    const second = presentCanvasComposerTint(host, 'halo-motion', icon as unknown as HTMLElement, tint as unknown as HTMLElement, 280, { color: 'red', opacity: 1 }, () => {});
    haloX = 20; view.dispatchEvent(new view.Event('resize'));
    await new Promise(resolve => setTimeout(resolve, 40));
    expect(actions.at(-1)).toEqual({ kind: 'finish', id: 'halo-motion', immediate: true });
    expect(halo.style.maskComposite).toBe(''); second?.();
  } finally { globalThis.getComputedStyle = previousStyle; view.close(); }
});

test('an unavailable compositor restores the real tint and releases the presenter', () => {
  const previousStyle = globalThis.getComputedStyle, view = new Window({ url: 'http://localhost/' });
  try {
    globalThis.getComputedStyle = view.getComputedStyle.bind(view) as typeof getComputedStyle;
    const panel = view.document.createElement('div'); panel.className = 'native-conversation-popover';
    panel.innerHTML = '<div class="mark"></div>';
    const { tint, setRect } = attachComposerMaterial(panel as unknown as HTMLElement);
    view.document.body.append(panel);
    const icon = panel.querySelector('.mark')!;
    const rect = { x: 0, y: 0, left: 0, top: 0, right: 100, bottom: 40, width: 100, height: 40, toJSON() {} } as DOMRect;
    setRect(() => rect); icon.getBoundingClientRect = () => rect;
    let listener: ((message: any) => void) | undefined, completed = 0;
    const messages: any[] = [];
    const host = { disposed: false, post(message: unknown) { messages.push(message); },
      onMessage(fn: typeof listener) { listener = fn; return () => { listener = undefined; }; }, onDispose() { return () => {}; },
      stageChatWash() { return () => {}; },
    } as unknown as CanvasDesktopHost;
    presentCanvasComposerTint(host, 'w1', icon as unknown as HTMLElement, tint as unknown as HTMLElement, 280, { color: 'red', opacity: 1 }, () => completed++);
    expect(tint.style.opacity).toBe('1'); expect(tint.style.getPropertyPriority('opacity')).toBe('important');
    listener?.({ kind: 'chat-wash-error', id: 'w1' });
    expect(tint.style.opacity).toBe('1'); expect(completed).toBe(1);
    expect(messages).toContainEqual({ kind: 'chat-wash-cancel', id: 'w1' });
  } finally { globalThis.getComputedStyle = previousStyle; void view.close(); }
});

test('wash handoff owns the previous picture until the fade finishes or its owner cancels', () => {
  const released: string[] = [], handoff = new ChatWashHandoff<string, string>(picture => released.push(picture));
  handoff.begin('a', 'old-a', 'wash-a', 100);
  expect(handoff.progress(100)).toBe(0);
  expect(handoff.progress(160)).toBe(.5);
  handoff.clear('stale'); expect(released).toEqual([]);
  handoff.begin('b', 'old-b', 'wash-b', 200);
  expect(released).toEqual(['old-a']);
  expect(handoff.progress(320)).toBe(1);
  handoff.clear('a'); expect(handoff.current?.id).toBe('b');
  handoff.clear('b'); handoff.clear('b');
  expect(released).toEqual(['old-a', 'old-b']);
});

test('a newer real content update ends a fade, while stale events cannot release a newer owner', () => {
  const released: string[] = [], handoff = new ChatWashHandoff<string, string>(picture => released.push(picture));
  handoff.begin('first', 'old-first', 'wash-first', 0, 4);
  handoff.contentChanged(5);
  expect(handoff.current).toBeUndefined(); expect(released).toEqual(['old-first']);
  handoff.begin('second', 'old-second', 'wash-second', 0, 7);
  handoff.contentChanged(5); handoff.contentChanged(7);
  expect(handoff.current?.id).toBe('second'); expect(released).toEqual(['old-first']);
  handoff.contentChanged(8); handoff.contentChanged(8);
  expect(released).toEqual(['old-first', 'old-second']);
});

test('the canvas wash expands from the identity and ends at the requested duration', () => {
  const rect = { x: 30, y: 100, width: 500, height: 56 }, center = { x: 50, y: 128 };
  const first = chatWashPose(rect, center, 0, 280), middle = chatWashPose(rect, center, 140, 280), last = chatWashPose(rect, center, 280, 280);
  expect(first.radius).toBe(0);
  expect(middle.radius).toBeGreaterThan(first.radius);
  expect(middle.opacity).toBeGreaterThan(0);
  expect(last.radius).toBeGreaterThan(middle.radius);
  expect(last.opacity).toBe(1);
  expect(last.done).toBe(true);
  // Compact layouts clip a wider tint plane; its disc must still reach the
  // far edge of that original plane on the same clock as the DOM animation.
  const waveRect = { x: -100, y: 100, width: 900, height: 56 };
  const compact = chatWashPose(rect, center, 140, 280, waveRect);
  expect(compact.radius).toBeGreaterThan(middle.radius);
  expect(compact.scale).toBe(middle.scale);
});

test('a finished wash waits for the presented tag so both return to the live chat in one capture', () => {
  const previousStyle = globalThis.getComputedStyle;
  const view = new Window({ url: 'http://localhost/' });
  let cancel: (() => void) | undefined;
  try {
    globalThis.getComputedStyle = view.getComputedStyle.bind(view) as typeof getComputedStyle;
    const panel = view.document.createElement('div'); panel.className = 'native-conversation-popover';
    panel.innerHTML = '<div class="mark"></div>';
    const { tint, setRect } = attachComposerMaterial(panel as unknown as HTMLElement, 'border-radius:20px; opacity:1', 'background:rgb(100, 30, 20)');
    view.document.body.append(panel);
    const icon = panel.querySelector('.mark')!;
    const rect = (left: number, top: number, width: number, height: number) => ({ x: left, y: top, left, top, right: left + width, bottom: top + height, width, height, toJSON() {} }) as DOMRect;
    setRect(() => rect(20, 100, 500, 56));
    icon.getBoundingClientRect = () => rect(30, 110, 24, 24);
    const actions: any[] = [];
    let listener: ((message: any) => void) | undefined, deferred: Array<() => void> = [], gated = true;
    const host = { disposed: false, post() {}, onMessage(fn: typeof listener) { listener = fn; return () => {}; }, onDispose() { return () => {}; },
      stageChatWash(action: any) { actions.push(action); return () => {}; },
      deferWashFinish(callback: () => void) { if (!gated) return false; deferred.push(callback); return true; } } as unknown as CanvasDesktopHost;
    tint.style.opacity = '1';
    cancel = presentCanvasComposerTint(host, 'w1', icon as unknown as HTMLElement, tint, 280, { color: 'rgba(20, 30, 40, 0.5)', opacity: .5 }, () => {});
    listener?.({ kind: 'chat-wash-end', id: 'w1' });
    // The tag is still on the worker: the tint stays held and no handback is staged.
    expect(tint.style.opacity).toBe('0.5');
    expect(actions.map(action => action.kind)).toEqual(['start']);
    gated = false; deferred.splice(0).forEach(callback => callback());
    expect(tint.style.opacity).toBe('1');
    expect(actions.map(action => action.kind)).toEqual(['start', 'finish']);
  } finally { cancel?.(); globalThis.getComputedStyle = previousStyle; view.close(); }
});

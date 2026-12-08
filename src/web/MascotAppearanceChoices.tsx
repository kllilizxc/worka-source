import { Button, Tabs, TabsContent, TabsList, TabsTrigger } from '@realiz3r/worka-ui';
import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { DEFAULT_MASCOT_APPEARANCE, type MascotAppearance } from '../shared/mascot/appearance';
import { MascotView, type MascotDesignResolver } from '../shared/mascot/renderer';
import type { MascotCatalog, MascotChoice } from './mascot-packs';
import { useTheme } from './themes';
import { ui } from './ui-copy';
import './mascot-appearance-settings.css';

/** The same renderer used by the composer, with optional, disposable preview motion. */
export function MascotPreview({ appearance, resolver, expanded = false, animated = false, onView }: {
  appearance: MascotAppearance;
  resolver: MascotDesignResolver;
  expanded?: boolean;
  animated?: boolean;
  /** Owners animating the size supply it directly instead of waiting for ResizeObserver. */
  onView?(view: MascotView | null): void;
}) {
  const { theme } = useTheme();
  const host = useRef<HTMLSpanElement>(null);
  const renderer = useRef<MascotView | null>(null);
  const restartMotion = useRef<(() => void) | undefined>(undefined);
  const notifyView = useRef(onView);
  notifyView.current = onView;
  const manualSize = Boolean(onView);
  useEffect(() => {
    const node = host.current;
    if (!node) return;
    const view = new MascotView(node, { ...appearance, appearance: theme?.colorScheme === 'dark' ? 'dark' : 'light', resolver, manualSize });
    renderer.current = view;
    notifyView.current?.(view);
    if (!expanded && !animated) return () => { notifyView.current?.(null); renderer.current = null; view.destroy(); };
    const win = node.ownerDocument.defaultView!;
    const doc = node.ownerDocument;
    const motion = win.matchMedia?.('(prefers-reduced-motion: reduce)');
    let frame = 0, blinkTimer = 0, ambientTimer = 0, blinkStart = 0, disposed = false;
    const moving = () => !disposed && !doc.hidden && !motion?.matches;
    const stop = () => {
      if (frame) win.cancelAnimationFrame(frame);
      win.clearTimeout(blinkTimer); win.clearTimeout(ambientTimer);
      frame = blinkTimer = ambientTimer = 0;
      view.setBlink(0).setGaze(0, 0);
    };
    const tick = () => {
      frame = 0;
      if (!moving()) return;
      const progress = Math.min(1, (win.performance.now() - blinkStart) / 220);
      view.setBlink(Math.sin(progress * Math.PI));
      if (progress < 1) frame = win.requestAnimationFrame(tick);
    };
    const planBlink = () => {
      if (!moving()) return;
      blinkTimer = win.setTimeout(() => {
        blinkStart = win.performance.now(); frame = win.requestAnimationFrame(tick); planBlink();
      }, 2400 + Math.random() * 2200);
    };
    const ambient = () => {
      if (!moving() || !view.ambient) return;
      view.setTime(win.performance.now());
      ambientTimer = win.setTimeout(ambient, 80);
    };
    const resume = () => { stop(); if (moving()) { planBlink(); ambient(); } };
    restartMotion.current = resume;
    const pointer = (event: PointerEvent) => {
      if (!moving() || !animated) return;
      const bounds = node.getBoundingClientRect();
      const x = event.clientX - bounds.left - Math.min(bounds.width, 120) / 2;
      const y = event.clientY - bounds.top - bounds.height / 2;
      const clamp = (value: number) => Math.max(-1, Math.min(1, value));
      view.setGaze(clamp(x / 230), clamp(y / 230), { near: Math.max(0, 1 - Math.hypot(x, y) / 240) });
    };
    const leave = () => view.setGaze(0, 0);
    doc.addEventListener('visibilitychange', resume);
    doc.addEventListener('pointermove', pointer);
    doc.addEventListener('pointerleave', leave);
    motion?.addEventListener('change', resume);
    resume();
    return () => {
      disposed = true; stop();
      if (restartMotion.current === resume) restartMotion.current = undefined;
      doc.removeEventListener('visibilitychange', resume);
      doc.removeEventListener('pointermove', pointer);
      doc.removeEventListener('pointerleave', leave);
      motion?.removeEventListener('change', resume);
      notifyView.current?.(null); renderer.current = null; view.destroy();
    };
  }, [expanded, animated, manualSize]);
  useEffect(() => {
    const view = renderer.current;
    if (!view) return;
    view.setResolver(resolver).setBody(appearance.bodyId).setEyes(appearance.eyesId)
      .setAppearance(theme?.colorScheme === 'dark' ? 'dark' : 'light');
    restartMotion.current?.();
  }, [appearance.bodyId, appearance.eyesId, expanded, animated, theme, resolver]);
  const body = resolver.body(appearance.bodyId) ?? resolver.body(DEFAULT_MASCOT_APPEARANCE.bodyId);
  return <span ref={host} className={`mascot-settings-preview${expanded ? ' is-expanded' : ''}`} data-body={appearance.bodyId}
    data-material={body?.material ?? 'solid'} data-composer-blur={appearance.composerBlur === false ? 'false' : 'true'} aria-hidden="true" />;
}

function selectByKeyboard(event: KeyboardEvent<HTMLDivElement>) {
  if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
  const options = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]:not(:disabled)')];
  const current = options.indexOf(event.target as HTMLButtonElement);
  if (current < 0 || !options.length) return;
  event.preventDefault();
  const next = event.key === 'Home' ? 0 : event.key === 'End' ? options.length - 1
    : (current + (event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 1) + options.length) % options.length;
  options[next]!.focus();
  options[next]!.click();
}

/** Built-in copy is localized; an installed pack's own labels are shown as written. */
export const mascotChoiceText = (choice: MascotChoice, field: 'label' | 'description') => choice.pack ? choice[field] : ui.known(choice[field]);

/** Settings keep their two groups; the welcome uses the same choices in two tabs. */
export function MascotAppearanceChoices({ appearance, catalog, onChange, disabled = false, layout = 'groups', autoAdvanceBody = false }: {
  appearance: MascotAppearance;
  catalog: MascotCatalog;
  disabled?: boolean;
  layout?: 'groups' | 'tabs';
  autoAdvanceBody?: boolean;
  onChange(patch: Partial<Pick<MascotAppearance, 'bodyId' | 'eyesId'>>): void;
}) {
  const bodyLabelId = useId(), eyesLabelId = useId();
  const [part, setPart] = useState<'body' | 'eyes'>('body');
  const eyesTab = useRef<HTMLButtonElement>(null);
  const moveFocus = useRef(false);
  useLayoutEffect(() => {
    if (part === 'eyes' && moveFocus.current) {
      moveFocus.current = false;
      eyesTab.current?.focus({ preventScroll: true });
    }
  }, [part]);
  const choose = (kind: 'body' | 'eyes', id: string) => {
    if (disabled) return;
    onChange(kind === 'body' ? { bodyId: id } : { eyesId: id });
    if (kind === 'body' && layout === 'tabs' && autoAdvanceBody) {
      moveFocus.current = true; setPart('eyes');
    }
  };
  const choices = (kind: 'body' | 'eyes') => {
    const items = kind === 'body' ? catalog.bodies : catalog.eyes;
    const selected = kind === 'body' ? appearance.bodyId : appearance.eyesId;
    const focusId = items.some(item => item.id === selected) ? selected : items[0]?.id;
    return <div className="mascot-settings-choices" role="radiogroup" aria-label={kind === 'body' ? ui('身体') : ui('眼睛')} onKeyDown={disabled ? undefined : selectByKeyboard}>
      {items.map(item => <Button key={item.id} type="button" variant="ghost" className="mascot-settings-choice" role="radio" disabled={disabled}
        aria-checked={selected === item.id} tabIndex={focusId === item.id ? 0 : -1}
        aria-label={mascotChoiceText(item, 'label')} title={item.pack ? `${mascotChoiceText(item, 'description')} · ${item.pack}` : mascotChoiceText(item, 'description')}
        onClick={() => choose(kind, item.id)}>
        <MascotPreview appearance={{ ...appearance, [kind === 'body' ? 'bodyId' : 'eyesId']: item.id }} resolver={catalog.resolver} />
        <span>{mascotChoiceText(item, 'label')}</span>
      </Button>)}
    </div>;
  };
  if (layout === 'tabs') return <Tabs className="mascot-appearance-tabs" value={part} onValueChange={value => setPart(value as 'body' | 'eyes')}>
    <TabsList aria-label={ui('形象部件')}>
      <TabsTrigger value="body" disabled={disabled}>{ui('身体')}</TabsTrigger>
      <TabsTrigger ref={eyesTab} value="eyes" disabled={disabled}>{ui('眼睛')}</TabsTrigger>
    </TabsList>
    <TabsContent value="body">{choices('body')}</TabsContent>
    <TabsContent value="eyes">{choices('eyes')}</TabsContent>
  </Tabs>;
  return <div className="mascot-settings-groups">
    <section className="mascot-settings-group" aria-labelledby={bodyLabelId}><h3 id={bodyLabelId}>{ui('身体')}</h3>{choices('body')}</section>
    <section className="mascot-settings-group" aria-labelledby={eyesLabelId}><h3 id={eyesLabelId}>{ui('眼睛')}</h3>{choices('eyes')}</section>
  </div>;
}

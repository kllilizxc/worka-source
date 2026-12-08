import { Button, Input, Label, ScrollArea } from '@realiz3r/worka-ui';
import { ArrowLeft, ArrowRight, Eye, EyeOff, LoaderCircle, Sparkle } from 'lucide-react';
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { createPortal } from 'react-dom';
import type { DecisionStatus } from '../decision-settings';
import { DEFAULT_MASCOT_APPEARANCE } from '../shared/mascot/appearance';
import type { MascotView } from '../shared/mascot/renderer';
import { useWorkbenchClient } from './connection-context';
import { MascotAppearanceChoices, MascotPreview, mascotChoiceText } from './MascotAppearanceChoices';
import { SuperAgentIllustration } from './SuperAgentIllustration';
import { useHostLocale } from './locales';
import { useMascotCatalog } from './mascot-packs';
import { useSetMascotAppearance, useMascotAppearance } from './mascot-preference';
import { ui } from './ui-copy';
import { escapeLayer, useEscapeBack } from './use-escape-back';

export interface SuperAgentWelcomeProps {
  /** Resolves only after the server has durably accepted the first introduction. */
  onComplete(): Promise<void>;
  /** Removes the welcome and gives control to the already mounted Home session. */
  onEnter(): void;
  onBackToModels?(): void;
  /** The real composer's mascot surface, in viewport coordinates. */
  getComposerTarget?(): DOMRect | null;
}

type Step = 'decision' | 'appearance' | 'ready';
type HeroPose = { left: number; top: number; width: number; height: number; scale: number };

function requestError(cause: unknown, fallback: string, secret = '') {
  const message = cause instanceof Error ? cause.message : fallback;
  return secret ? message.split(secret).join('••••••••') : message;
}

/** The real model and Home session remain outside this short, optional setup. */
export function SuperAgentWelcome({ onComplete, onEnter, onBackToModels, getComposerTarget }: SuperAgentWelcomeProps) {
  useHostLocale();
  const client = useWorkbenchClient();
  const currentAppearance = useMascotAppearance();
  const saveAppearance = useSetMascotAppearance();
  const catalog = useMascotCatalog();
  const [draft, setDraft] = useState(currentAppearance);
  const [step, setStep] = useState<Step>('decision');
  const stepRef = useRef<Step>('decision');
  const [motionPhase, setMotionPhase] = useState<'celebrate' | 'travel'>('celebrate');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [decisionStatus, setDecisionStatus] = useState<DecisionStatus>();
  const [decisionLoading, setDecisionLoading] = useState(true);
  const [decisionBusy, setDecisionBusy] = useState(false);
  const [decisionError, setDecisionError] = useState('');
  const [decisionReadFailed, setDecisionReadFailed] = useState(false);
  const [key, setKey] = useState('');
  const [revealKey, setRevealKey] = useState(false);
  const keyInput = useRef<HTMLInputElement>(null);
  const inFlight = useRef(false);
  const decisionOperation = useRef<symbol | null>(null);
  const decisionGeneration = useRef(0);
  const statusGeneration = useRef(0);
  const mounted = useRef(true);
  const entered = useRef(false);
  const callbacks = useRef({ onComplete, onEnter, onBackToModels, getComposerTarget });
  callbacks.current = { onComplete, onEnter, onBackToModels, getComposerTarget };
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const hero = useRef<HTMLDivElement>(null);
  const heroMotion = useRef<HTMLDivElement>(null);
  const heroView = useRef<MascotView | null>(null);
  const heroPose = useRef<HeroPose>({ left: 0, top: 0, width: 64, height: 56, scale: 1.85 });
  const cancelMotion = useRef<(() => void) | undefined>(undefined);
  const titleId = useId(), keyId = useId(), decisionErrorId = useId(), errorId = useId();
  const catalogReady = !catalog.pending;
  // A saved pack is allowed to arrive. Never flash or persist the fallback while listing is pending.
  const appearance = catalogReady ? {
    ...draft,
    bodyId: catalog.bodies.some(choice => choice.id === draft.bodyId) ? draft.bodyId : DEFAULT_MASCOT_APPEARANCE.bodyId,
    eyesId: catalog.eyes.some(choice => choice.id === draft.eyesId) ? draft.eyesId : DEFAULT_MASCOT_APPEARANCE.eyesId,
  } : draft;
  const body = catalog.bodies.find(item => item.id === appearance.bodyId);
  const eyes = catalog.eyes.find(item => item.id === appearance.eyesId);
  const selection = body && eyes ? `${mascotChoiceText(body, 'label')} · ${mascotChoiceText(eyes, 'label')}` : '';

  const clearSecret = useCallback(() => {
    setKey(''); setRevealKey(false);
    if (keyInput.current) { keyInput.current.value = ''; keyInput.current.type = 'password'; }
  }, []);
  const goTo = (next: Step) => {
    decisionGeneration.current++;
    clearSecret(); setDecisionError(''); setError('');
    stepRef.current = next; setStep(next);
  };
  const backToModels = () => {
    decisionGeneration.current++; clearSecret(); callbacks.current.onBackToModels?.();
  };
  const enter = useCallback(() => {
    if (entered.current || !mounted.current) return;
    entered.current = true;
    cancelMotion.current?.();
    dialog.current?.close();
    callbacks.current.onEnter();
  }, []);
  const back = () => {
    if (stepRef.current === 'ready') enter();
    else if (stepRef.current === 'appearance' && !inFlight.current) goTo('decision');
    else if (stepRef.current === 'decision' && callbacks.current.onBackToModels) backToModels();
  };
  useEscapeBack(true, escapeLayer.confirmation, back, dialog);

  const readDecision = useCallback(async () => {
    const ticket = ++statusGeneration.current;
    setDecisionLoading(true); setDecisionReadFailed(false); setDecisionError('');
    try {
      const status = await client.rpc('decisions.settings.get', {});
      if (mounted.current && statusGeneration.current === ticket) setDecisionStatus(status);
    } catch (cause) {
      if (mounted.current && statusGeneration.current === ticket) {
        setDecisionStatus(undefined); setDecisionReadFailed(true);
        setDecisionError(requestError(cause, ui('没能读取模型设置')));
      }
    } finally {
      if (mounted.current && statusGeneration.current === ticket) setDecisionLoading(false);
    }
  }, [client]);
  useEffect(() => {
    mounted.current = true;
    decisionOperation.current = null; setDecisionBusy(false); setDecisionStatus(undefined);
    void readDecision();
    const hide = () => clearSecret();
    window.addEventListener('pagehide', hide);
    return () => {
      mounted.current = false; decisionGeneration.current++; statusGeneration.current++;
      cancelMotion.current?.();
      if (keyInput.current) { keyInput.current.value = ''; keyInput.current.type = 'password'; }
      window.removeEventListener('pagehide', hide);
    };
  }, [client, clearSecret, readDecision]);
  useLayoutEffect(() => {
    const node = dialog.current;
    if (!node) return;
    if (!node.open) node.showModal();
    return () => node.close();
  }, []);
  useLayoutEffect(() => {
    if (step === 'appearance') dialog.current?.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"]')?.focus({ preventScroll: true });
    else if (step === 'ready') dialog.current?.querySelector<HTMLButtonElement>('.super-agent-welcome-fast-forward')?.focus({ preventScroll: true });
    else title.current?.focus({ preventScroll: true });
  }, [step, catalogReady]);

  const applyPose = useCallback((pose: HeroPose) => {
    heroPose.current = pose;
    if (hero.current) Object.assign(hero.current.style, {
      left: `${pose.left}px`, top: `${pose.top}px`, width: `${pose.width}px`, height: `${pose.height}px`, transform: `scale(${pose.scale})`,
    });
    heroView.current?.resize(pose.width, pose.height);
  }, []);
  const attachHero = useCallback((view: MascotView | null) => { heroView.current = view; if (view) view.resize(heroPose.current.width, heroPose.current.height); }, []);
  useLayoutEffect(() => {
    if (step !== 'appearance' || !catalogReady) return;
    const node = stage.current, outer = dialog.current;
    if (!node || !outer) return;
    const place = () => {
      const seat = node.getBoundingClientRect(), bounds = outer.getBoundingClientRect();
      const scale = 1.85;
      applyPose({ left: seat.left - bounds.left + (seat.width - 64 * scale) / 2,
        top: seat.top - bounds.top + (seat.height - 56 * scale) / 2, width: 64, height: 56, scale });
    };
    place();
    const observer = new ResizeObserver(place); observer.observe(node);
    outer.addEventListener('scroll', place, true); window.addEventListener('resize', place);
    return () => { observer.disconnect(); outer.removeEventListener('scroll', place, true); window.removeEventListener('resize', place); };
  }, [step, catalogReady, applyPose]);

  const celebrating = step === 'ready';
  useEffect(() => {
    if (!celebrating) return;
    const node = heroMotion.current, outer = dialog.current;
    const motion = window.matchMedia?.('(prefers-reduced-motion: reduce)');
    if (!node || !outer || motion?.matches || document.hidden || typeof node.animate !== 'function') { enter(); return; }
    let disposed = false, frame = 0;
    let animation: Animation | undefined;
    let resolveFrame: ((completed: boolean) => void) | undefined;
    const stop = () => {
      disposed = true; animation?.cancel();
      if (frame) window.cancelAnimationFrame(frame);
      window.clearTimeout(deadline);
      resolveFrame?.(false); resolveFrame = undefined;
    };
    const finishEarly = () => { if (motion?.matches || document.hidden) enter(); };
    const deadline = window.setTimeout(enter, 2200);
    cancelMotion.current = stop;
    motion?.addEventListener('change', finishEarly);
    document.addEventListener('visibilitychange', finishEarly);
    const target = () => {
      try {
        const rect = callbacks.current.getComposerTarget?.();
        return rect && [rect.left, rect.top, rect.width, rect.height].every(Number.isFinite) && rect.width > 0 && rect.height > 0 ? rect : null;
      } catch { return null; }
    };
    const tween = (duration: number, paint: (p: number) => boolean) => new Promise<boolean>(resolve => {
      const start = performance.now(); resolveFrame = resolve;
      const tick = (now: number) => {
        frame = 0;
        if (disposed) return resolve(false);
        const raw = Math.min(1, (now - start) / duration);
        const p = raw < .5 ? 4 * raw ** 3 : 1 - (-2 * raw + 2) ** 3 / 2;
        if (!paint(p)) { resolveFrame = undefined; return resolve(false); }
        if (raw === 1) { resolveFrame = undefined; resolve(true); }
        else frame = window.requestAnimationFrame(tick);
      };
      frame = window.requestAnimationFrame(tick);
    });
    void (async () => {
      try {
        animation = node.animate([
          { transform: 'translateY(0) rotate(0) scale(1)' },
          { transform: 'translateY(6px) rotate(-5deg) scale(1.08,.92)', offset: .18 },
          { transform: 'translateY(-32px) rotate(8deg) scale(.98,1.04)', offset: .43 },
          { transform: 'translateY(-14px) rotate(-6deg) scale(1)', offset: .63 },
          { transform: 'translateY(3px) rotate(2deg) scale(1.06,.95)', offset: .82 },
          { transform: 'translateY(0) rotate(0) scale(1)' },
        ], { duration: 720, easing: 'ease-out' });
        await animation.finished;
        if (disposed) return;
        if (!target()) { enter(); return; }
        setMotionPhase('travel');
        const from = { ...heroPose.current };
        const landed = await tween(620, p => {
          const end = target(); if (!end) return false;
          const bounds = outer.getBoundingClientRect();
          const left = end.left - bounds.left + end.width / 2 - 32, top = end.top - bounds.top;
          applyPose({ left: from.left + (left - from.left) * p,
            top: from.top + (top - from.top) * p - Math.sin(Math.PI * p) * 28,
            width: 64, height: 56, scale: from.scale + (1 - from.scale) * p });
          return true;
        });
        if (disposed) return;
        if (!landed) { enter(); return; }
        const end = target();
        if (end && (Math.abs(end.width - 64) > 1 || Math.abs(end.height - 56) > 1)) await tween(430, p => {
          const rect = target(); if (!rect) return false;
          const bounds = outer.getBoundingClientRect(), width = 64 + (rect.width - 64) * p;
          applyPose({ left: rect.left - bounds.left + (rect.width - width) / 2, top: rect.top - bounds.top,
            width, height: 56 + (rect.height - 56) * p, scale: 1 });
          return true;
        });
        if (!disposed) enter();
      } catch { if (!disposed) enter(); }
    })();
    return () => {
      stop(); if (cancelMotion.current === stop) cancelMotion.current = undefined;
      motion?.removeEventListener('change', finishEarly); document.removeEventListener('visibilitychange', finishEarly);
    };
  }, [celebrating, enter, applyPose]);

  const saveDecision = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (stepRef.current !== 'decision' || decisionOperation.current) return;
    const credential = key.trim();
    if (!credential && (!decisionStatus?.configured || decisionLoading || decisionReadFailed)) return;
    const operation = Symbol('decision-save'), generation = ++decisionGeneration.current;
    decisionOperation.current = operation; statusGeneration.current++;
    setDecisionLoading(false); setDecisionBusy(true); setDecisionError('');
    const current = () => mounted.current && decisionGeneration.current === generation && decisionOperation.current === operation;
    try {
      // Saving a new credential returns the authoritative model; an unread status never supplies a default.
      let status = credential ? await client.rpc('decisions.key.set', { key: credential }) : decisionStatus!;
      if (!current()) return;
      if (!status.configured || !status.model) throw new Error(ui('没能保存模型设置'));
      setDecisionStatus(status); setDecisionReadFailed(false);
      if (!status.experimental) status = await client.rpc('decisions.settings.save', { model: status.model, experimental: true });
      if (!current()) return;
      setDecisionStatus(status); goTo('appearance');
    } catch (cause) {
      if (current()) { setRevealKey(false); setDecisionError(requestError(cause, ui('没能保存模型设置'), credential)); }
    } finally {
      if (decisionOperation.current === operation) {
        decisionOperation.current = null;
        if (mounted.current) setDecisionBusy(false);
      }
    }
  };
  const complete = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (inFlight.current || stepRef.current !== 'appearance' || !catalogReady) return;
    inFlight.current = true; setBusy(true); setError('');
    try {
      if (!await saveAppearance(appearance)) { setError(ui('形象还没保存好，请再试一次。')); return; }
      if (!mounted.current) return;
      await callbacks.current.onComplete();
      if (!mounted.current) return;
      stepRef.current = 'ready'; setStep('ready');
    } catch (cause) {
      if (mounted.current) setError(requestError(cause, ui('还没保存好，请再试一次。')));
    } finally { inFlight.current = false; if (mounted.current) setBusy(false); }
  };

  return createPortal(<dialog ref={dialog} className="super-agent-welcome" data-step={step} data-motion={motionPhase}
    aria-labelledby={titleId} onCancel={event => { event.preventDefault(); back(); }}>
    <div className="super-agent-welcome-backdrop" />
    <ScrollArea className="super-agent-welcome-scroll">
      <div className="super-agent-welcome-page">
        {step === 'decision' ? <section className="super-agent-welcome-decision">
          <SuperAgentIllustration scene="decision" />
          <div className="super-agent-welcome-decision-content">
            {onBackToModels && <Button type="button" variant="ghost" className="super-agent-welcome-back" onClick={backToModels}><ArrowLeft size={16} />{ui('返回模型')}</Button>}
            <header className="super-agent-welcome-decision-intro">
              <p className="super-agent-welcome-eyebrow">{ui('Decision API · 可选')}</p>
              <h1 ref={title} id={titleId} tabIndex={-1}>{ui('让我更快跟上新进展')}</h1>
              <p>{ui('也可以先跳过，之后随时开启。')}</p>
            </header>
            <form className="super-agent-welcome-decision-form" onSubmit={saveDecision} aria-busy={decisionBusy}>
              <div className="super-agent-welcome-key-label"><Label htmlFor={keyId}>{ui('OpenAI API Key')}</Label></div>
              <div className="super-agent-welcome-key">
                <Input ref={keyInput} id={keyId} type={revealKey ? 'text' : 'password'} autoComplete="off" autoCapitalize="none" spellCheck={false}
                  value={key} maxLength={4096} placeholder={decisionStatus?.configured ? '••••••••' : 'sk-…'} disabled={decisionBusy}
                  aria-describedby={decisionError ? decisionErrorId : undefined} onChange={event => setKey(event.target.value)} />
                <Button type="button" variant="ghost" disabled={decisionBusy} aria-controls={keyId} aria-pressed={revealKey}
                  aria-label={revealKey ? ui('隐藏 API Key') : ui('显示 API Key')} onClick={() => setRevealKey(value => !value)}>
                  {revealKey ? <EyeOff size={16} /> : <Eye size={16} />}{revealKey ? ui('隐藏') : ui('显示')}
                </Button>
              </div>
              {decisionLoading && <p className="super-agent-welcome-note" role="status">{ui('正在读取设置…')}</p>}
              {!decisionLoading && decisionStatus?.configured && <p className="super-agent-welcome-note">{ui('已保存 Key，可以直接继续。')}</p>}
              {decisionError && <p id={decisionErrorId} className="super-agent-welcome-error" role="alert">{decisionError}</p>}
              {decisionReadFailed && <Button type="button" size="sm" variant="ghost" disabled={decisionBusy || decisionLoading} onClick={() => void readDecision()}>{ui('重新读取')}</Button>}
              <footer className="super-agent-welcome-decision-actions">
                <Button type="submit" disabled={decisionBusy || (!key.trim() && (decisionLoading || decisionReadFailed || !decisionStatus?.configured))}>
                  {decisionBusy && <LoaderCircle size={16} className="animate-spin" />}{decisionBusy ? ui('正在保存…') : ui('启用并继续')}
                </Button>
                <Button type="button" variant="ghost" onClick={() => goTo('appearance')}>{ui('暂时跳过')}</Button>
              </footer>
            </form>
            <details className="super-agent-welcome-key-guide">
              <summary>{ui('Pro 用户怎么获取 Key？')}</summary>
              <ol>
                <li>{ui('用订阅邮箱登录 ChatGPT，打开')}{' '}<a href="https://chatgpt.com/settings/billing" target="_blank" rel="noopener noreferrer">{ui('设置 → 账单')}</a>{ui('，领取 API credits，并关联自己拥有的 API 组织。')}</li>
                <li>{ui('用相同邮箱登录')}{' '}<a href="https://platform.openai.com/api-keys" target="_blank" rel="noopener noreferrer">{ui('OpenAI API 平台')}</a>{ui('，选择领取额度的组织中的项目，在 API Keys 点击 Create new secret key。')}</li>
                <li>{ui('把新建的 Key 粘贴回这里，选择“启用并继续”。')}</li>
              </ol>
              <p>{ui('需有效付费 Pro 订阅满 7 天，且拥有接收额度的 API 组织。额度与到期时间以账单页为准。')}</p>
              <p>{ui('Decision API 可使用已领取的 API credits；额度用尽后按 API 账户余额与计费设置处理。')}</p>
              <div className="super-agent-welcome-guide-links">
                <a href="https://developers.openai.com/api/docs/guides/chatgpt-api-credits" target="_blank" rel="noopener noreferrer">{ui('API credits 官方说明')}</a>
                <a href="https://help.openai.com/en/articles/9186755-managing-projects-in-the-api-platform" target="_blank" rel="noopener noreferrer">{ui('API 项目与 Key 管理')}</a>
              </div>
            </details>
          </div>
        </section> : <form className="super-agent-welcome-appearance" onSubmit={complete} aria-busy={busy}>
          {step === 'appearance' && <Button type="button" variant="ghost" className="super-agent-welcome-back" disabled={busy} onClick={() => goTo('decision')}><ArrowLeft size={16} />{ui('返回')}</Button>}
          <header className="super-agent-welcome-intro">
            <div ref={stage} className="super-agent-welcome-stage" aria-hidden="true"><span className="super-agent-welcome-shadow" /></div>
            <h1 ref={title} id={titleId} tabIndex={-1}>{step === 'appearance' ? ui('先给我挑个样子') : ui('那我们，认识一下。')}</h1>
            {step === 'appearance' && <p>{ui('身体和眼睛，怎么搭都可以。')}</p>}
          </header>
          <div className="super-agent-welcome-choices" aria-hidden={step === 'ready'} inert={step === 'ready'}>
            <MascotAppearanceChoices appearance={appearance} catalog={catalog} onChange={patch => setDraft(current => ({ ...current, ...patch }))} layout="tabs" autoAdvanceBody disabled={busy || !catalogReady || step === 'ready'} />
            <p className="super-agent-welcome-selection" aria-live="polite">{catalogReady ? selection : ui('正在读取形象…')}</p>
          </div>
          {step === 'appearance' && <footer className="super-agent-welcome-footer">
            {error && <p id={errorId} className="super-agent-welcome-error" role="alert">{error}</p>}
            <Button type="submit" disabled={busy || !catalogReady} aria-describedby={error ? errorId : undefined}>
              {busy ? <LoaderCircle size={16} className="animate-spin" /> : <ArrowRight size={16} />}{busy ? ui('正在保存…') : ui('就选这个')}
            </Button>
            <p>{ui('以后也可以随时换。')}</p>
          </footer>}
        </form>}
      </div>
    </ScrollArea>
    {step !== 'decision' && catalogReady && <div ref={hero} className="super-agent-welcome-hero" aria-hidden="true">
      <div ref={heroMotion} className="super-agent-welcome-hero-motion"><MascotPreview appearance={appearance} resolver={catalog.resolver} animated={step === 'appearance'} onView={attachHero} /></div>
      <span className="super-agent-welcome-sparkles"><Sparkle /><Sparkle /><Sparkle /><Sparkle /></span>
    </div>}
    {step === 'ready' && <Button type="button" variant="ghost" className="super-agent-welcome-fast-forward" onClick={enter}>{ui('立即开始')}<ArrowRight size={16} /></Button>}
  </dialog>, document.body);
}

import { useEffect, useRef } from 'react';
import type { Context } from '@deepseek-ai/cordis';
import type { SettingsLauncherOwnerProps, SettingsOnboardingOwnerProps } from '@deepseek-ai/dsh-client-ui-settings/client';
import { MODEL_SETTINGS_BRIDGE, MODEL_SETTINGS_VERSION } from '../model-settings-contract';
import { isModelSettingsFrame, modelSettingsSection } from '../native-frame-contract';
import { installEscapePress } from '../escape-press';
import responsiveStyles from './model-settings.css' with { type: 'text' };

/** Use the official shell's public navigation; it retains ownership of Models and its login flows. */
export function mountModelSettings(ctx: Context, connectionId: string): boolean {
  if (!isModelSettingsFrame(window.name)) return false;
  const publish = (type: 'ready' | 'close' | 'desktop') => window.parent.postMessage({
    bridge: MODEL_SETTINGS_BRIDGE, version: MODEL_SETTINGS_VERSION, connectionId, type,
  }, window.location.origin);
  const stepId = 'worka-model-settings';
  ctx.effect(() => {
    const style = document.createElement('style'); style.textContent = responsiveStyles;
    document.documentElement.setAttribute('data-worka-model-settings', ''); document.head.append(style);
    const stopEscapePress = installEscapePress(window, () => publish('desktop'));
    return () => { stopEscapePress(); style.remove(); document.documentElement.removeAttribute('data-worka-model-settings'); };
  });
  function OpenModels({ openSection }: SettingsOnboardingOwnerProps) {
    useEffect(() => { openSection(modelSettingsSection(window.name)); }, [openSection]);
    // Keep this explicitly requested step until the frame closes. Automatic first-run
    // steps must not take over the configuration surface or write onboarding preferences.
    return null;
  }
  function Launcher({ openOnboarding, settingsOpen }: SettingsLauncherOwnerProps) {
    const started = useRef(false), shown = useRef(false);
    useEffect(() => {
      if (!started.current) { started.current = true; openOnboarding(stepId); }
      if (settingsOpen) { shown.current = true; publish('ready'); }
      else if (shown.current) publish('close');
    }, [settingsOpen, openOnboarding]);
    return null;
  }
  ctx.slots.inject('settings.onboarding', () => ctx.slots.register({
    name: 'settings.onboarding', id: stepId, order: Number.MAX_SAFE_INTEGER,
  }, OpenModels));
  ctx.slots.inject('settings.launcher', () => ctx.slots.register({
    name: 'settings.launcher', priority: -20,
  }, Launcher));
  // Opening configuration never opens or retains a conversation behind it.
  ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: 'conversation', priority: -20 }, () => null));
  return true;
}

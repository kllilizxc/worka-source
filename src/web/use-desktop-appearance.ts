import { useCallback, useLayoutEffect, useMemo, useState } from 'react';
import type { DesktopRecord } from '../core/types';
import { normalizeDesktopAppearance, type DesktopAppearance } from '../shared/desktop-appearance';
import type { DesktopAppearancePreference } from './desktop-appearance-context';
import { getMascotAppearance } from './mascot-preference';
import { applyDesktopThemePreference, getLegacyThemePreference } from './themes';
import { applyDesktopUserMessageColor, getLegacyUserMessageColor } from './user-message-color';

export function useDesktopAppearancePreference(
  desktopId: string,
  desktop: DesktopRecord | undefined,
  save: (desktopId: string, patch: Partial<DesktopAppearance>, seed?: DesktopAppearance) => Promise<void>,
): DesktopAppearancePreference {
  // Old browser preferences are only a migration seed, never the active desktop.
  const [legacy] = useState(() => normalizeDesktopAppearance({
    ...getMascotAppearance(), theme: getLegacyThemePreference(), userMessageColor: getLegacyUserMessageColor(),
  }));
  const persisted = useMemo(() => normalizeDesktopAppearance(desktop?.appearance ?? {
    ...legacy, ...desktop?.mascotAppearance,
  }), [desktop?.appearance, desktop?.mascotAppearance, legacy]);
  const [pending, setPending] = useState<{ desktopId: string; patch: Partial<DesktopAppearance> }[]>([]);
  const appearance = useMemo(() => normalizeDesktopAppearance(Object.assign({}, persisted,
    ...pending.filter(edit => edit.desktopId === desktopId).map(edit => edit.patch))), [desktopId, pending, persisted]);
  const needsSeed = !desktop?.appearance;
  const update = useCallback(async (patch: Partial<DesktopAppearance>) => {
    if (!desktopId) return false;
    const edit = { desktopId, patch };
    setPending(edits => [...edits, edit]);
    try {
      await save(desktopId, patch, needsSeed ? legacy : undefined);
      return true;
    } catch {
      return false;
    } finally {
      setPending(edits => edits.filter(item => item !== edit));
    }
  }, [desktopId, legacy, needsSeed, save]);

  // Existing document-wide theme and iframe presentation are only projections.
  useLayoutEffect(() => {
    applyDesktopThemePreference(desktopId ? appearance.theme : undefined);
    applyDesktopUserMessageColor(desktopId ? appearance.userMessageColor : undefined);
  }, [desktopId, appearance.theme, appearance.userMessageColor]);
  useLayoutEffect(() => () => {
    applyDesktopThemePreference(undefined);
    applyDesktopUserMessageColor(undefined);
  }, []);

  return useMemo(() => ({ appearance, update }), [appearance, update]);
}

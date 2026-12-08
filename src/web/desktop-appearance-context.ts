import { createContext } from 'react';
import type { DesktopAppearance } from '../shared/desktop-appearance';

export interface DesktopAppearancePreference {
  appearance: DesktopAppearance;
  update(patch: Partial<DesktopAppearance>): Promise<boolean>;
}
export const DesktopAppearanceContext = createContext<DesktopAppearancePreference | undefined>(undefined);

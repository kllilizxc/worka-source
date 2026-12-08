import { DEFAULT_MASCOT_APPEARANCE, normalizeMascotAppearance, type MascotAppearance } from './mascot/appearance';

export const USER_MESSAGE_COLORS = [
  { id: 'gray', label: '默认灰' },
  { id: 'blue', label: '天蓝' },
  { id: 'teal', label: '青绿' },
  { id: 'violet', label: '淡紫' },
  { id: 'coral', label: '珊瑚' },
  { id: 'pink', label: '粉色' },
] as const;
export type UserMessageColor = typeof USER_MESSAGE_COLORS[number]['id'];

export interface DesktopAppearance extends MascotAppearance {
  theme: string;
  userMessageColor: UserMessageColor;
}
export const DEFAULT_DESKTOP_APPEARANCE: Readonly<DesktopAppearance> = Object.freeze({
  ...DEFAULT_MASCOT_APPEARANCE,
  theme: 'system',
  userMessageColor: 'gray',
});
export function normalizeUserMessageColor(value: unknown): UserMessageColor {
  return USER_MESSAGE_COLORS.find(color => color.id === value)?.id ?? 'gray';
}
export function normalizeDesktopAppearance(value: unknown): DesktopAppearance {
  const input = value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
  return {
    ...normalizeMascotAppearance(input),
    theme: typeof input.theme === 'string' && /^[a-z][a-z0-9-]*$/.test(input.theme) ? input.theme : 'system',
    userMessageColor: normalizeUserMessageColor(input.userMessageColor),
  };
}

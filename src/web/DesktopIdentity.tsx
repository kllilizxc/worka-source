import { useHostLocale } from "./locales";
import { defineMessages, selectMessages } from '@dsh-workbench/runtime/internal';
import { ui, uiLocale } from "./ui-copy";
import type { DesktopRecord } from "../core/types";

/** Translate the built-in default without changing stored or custom names. */
const defaultDesktopMessages = defineMessages('zh-CN', { name: '我的桌面' }, { en: { name: 'My desktop' } });
export const displayDesktopName = (name: string) => name === "我的桌面" || name === "My desktops" ? selectMessages(defaultDesktopMessages, uiLocale()).name : name;

/** Neutral initials identify desktops without adding a separate colour system. */
export function DesktopMonogram({ desktop }: { desktop: Pick<DesktopRecord, "id" | "name"> }) {
  useHostLocale();
  const initial = Array.from(displayDesktopName(desktop.name).trim())[0] ?? ui("桌");
  return <span className="desktop-monogram ui-tile" data-tone="neutral" aria-hidden="true">{initial.toUpperCase()}</span>;
}

export function DesktopIcon({ size = 20 }: { size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 28 24" fill="none" aria-hidden="true">
    <rect x="1.5" y="2.5" width="25" height="19" rx="4" fill="currentColor" opacity=".07" />
    <rect x="1.5" y="2.5" width="25" height="19" rx="4" stroke="currentColor" strokeWidth="1.5" opacity=".5" />
    <rect x="5.5" y="6.5" width="7" height="10" rx="1.75" fill="currentColor" opacity=".75" />
    <rect x="15" y="9" width="7.5" height="8" rx="1.75" fill="currentColor" opacity=".35" />
  </svg>;
}

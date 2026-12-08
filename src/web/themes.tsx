import { useHostLocale } from './locales';
import { ui } from './ui-copy';
import { useHostMessages } from './locales';
import { hostMessages } from './host-messages';
import { Button } from '@realiz3r/worka-ui/components/ui/button';
import { useContext, useSyncExternalStore, type KeyboardEvent } from "react";
import { DesktopAppearanceContext } from './desktop-appearance-context';
import { ThemeGlyph } from "./ThemeGlyph";
import { applyTheme, resolveTheme, type ThemeCatalog } from "@dsh-workbench/runtime/internal";
import { equal } from './snapshot-identity';
import { syncNativeAppearance } from './native-shell';

declare global { interface Window { __WORKA_THEMES__?: ThemeCatalog } }
let catalog = window.__WORKA_THEMES__;
let legacyPreference = 'system';
try { legacyPreference = localStorage.getItem('worka:theme') || 'system'; } catch {}
let desktopPreference: string | undefined;
const media = matchMedia('(prefers-color-scheme: dark)');
const listeners = new Set<() => void>();
let snapshot = { catalog, preference: legacyPreference, theme: catalog ? resolveTheme(catalog.themes, legacyPreference, media.matches) : undefined, notice: '' };
let appliedTheme: typeof snapshot.theme;
let appliedPreference: string | undefined;
function update() {
  let preference = desktopPreference ?? legacyPreference;
  let notice = '';
  if (catalog && preference !== 'system' && !catalog.themes.some(t => t.id === preference)) {
    notice = ui("主题 {p0} 已不可用，已跟随系统", { p0: preference });
    preference = 'system';
    if (desktopPreference === undefined) {
      legacyPreference = preference;
      try { localStorage.setItem('worka:theme', preference); } catch {}
    }
  }
  const resolved = catalog ? resolveTheme(catalog.themes, preference, media.matches) : undefined;
  const theme = snapshot.theme && resolved && equal(snapshot.theme, resolved) ? snapshot.theme : resolved;
  const nextCatalog = snapshot.catalog && catalog && equal(snapshot.catalog, catalog) ? snapshot.catalog : catalog;
  if (theme && (theme !== appliedTheme || preference !== appliedPreference || (typeof document !== 'undefined' && document.documentElement.dataset.workaTheme !== theme.id))) {
    appliedTheme = theme;
    appliedPreference = preference;
    applyTheme(theme);
    syncNativeAppearance(preference === 'system' ? 'system' : theme.colorScheme);
    // The browser's own chrome (status bar, address bar) takes the canvas colour, in dark too.
    // Every theme-color entry, not the first: a media-scoped one that the system preference selects would otherwise stay stale.
    try { for (const meta of document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')) meta.setAttribute('content', theme.tokens.card ?? theme.tokens.background); } catch { /* no document chrome to colour */ }
  }
  if (snapshot.catalog === nextCatalog && snapshot.preference === preference && snapshot.theme === theme && snapshot.notice === notice) return;
  snapshot = { catalog: nextCatalog, preference, theme, notice };
  for (const listener of listeners) listener();
}
window.addEventListener('worka-themes', event => { catalog = (event as CustomEvent<ThemeCatalog>).detail; update(); });
window.addEventListener('storage', event => {
  if (event.key === 'worka:theme' || event.key === null) {
    try { legacyPreference = localStorage.getItem('worka:theme') || 'system'; } catch { legacyPreference = 'system'; }
    update();
  }
});
media.addEventListener('change', update);
// Applying the saved theme must not depend on opening the appearance dialog.
update();
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
export function useTheme() { return useSyncExternalStore(subscribe, () => snapshot, () => snapshot); }
/** Legacy/bootstrap theme; active desktops persist through their appearance record. */
export const getLegacyThemePreference = () => legacyPreference;
export function setThemePreference(id: string): boolean {
  legacyPreference = id;
  let saved = false;
  try { localStorage.setItem('worka:theme', legacyPreference); saved = true; } catch {}
  update();
  return saved;
}
export function applyDesktopThemePreference(id: string | undefined) {
  desktopPreference = id;
  update();
}
/** Light before dark, then any custom themes in catalog order. */
const themeOrder = (id: string) => id === 'light' ? 0 : id === 'dark' ? 1 : 2;

export function ThemePicker({ onSaved }: { onSaved?(saved: boolean): void } = {}) {
  useHostLocale();
  const desktop = useContext(DesktopAppearanceContext);
  const choose = (id: string) => {
    if (desktop) void desktop.update({ theme: id }).then(saved => onSaved?.(saved));
    else { const saved = setThemePreference(id); onSaved?.(saved); }
  };
  const m = useHostMessages(hostMessages);
  const { catalog, preference: selected, notice } = useTheme();
  if (!catalog) return null;
  const name = (theme: {id:string;name:string} | undefined) => theme?.id === 'light' && theme.name === '浅色' ? m.light : theme?.id === 'dark' && theme.name === '深色' ? m.dark : theme?.name ?? m.system;
  const selectByKeyboard = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
    const options = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]')];
    const current = options.indexOf(event.target as HTMLButtonElement);
    if (current < 0) return;
    event.preventDefault();
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? options.length - 1
      : (current + (event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 1) + options.length) % options.length;
    options[next]!.focus();
    options[next]!.click();
  };
  return <div className="appearance-theme-picker" role="radiogroup" aria-label={ui('主题')} onKeyDown={selectByKeyboard}>
    {['system', ...catalog.themes.map(theme => theme.id).sort((a, b) => themeOrder(a) - themeOrder(b))].map(id => {
      const label = name(catalog.themes.find(theme => theme.id === id));
      return <Button key={id} type="button" variant="ghost" role="radio" aria-checked={id === selected} tabIndex={id === selected ? 0 : -1} aria-label={label} title={label} onClick={() => choose(id)}>
        <ThemeGlyph id={id} background={catalog.themes.find(theme => theme.id === id)?.tokens.background} />
        <span>{label}</span>
      </Button>;
    })}
    {(catalog.error || notice) && <span className="desktop-feedback is-error appearance-theme-error" role="alert">{catalog.error || notice}</span>}
  </div>;
}

/** Runtime theme values are supplied by the host, never bundled into notes. */
export interface Theme { id: string; name: string; colorScheme: "light" | "dark"; tokens: Record<string, string> }
export interface ThemeCatalog { revision: string; themes: Theme[]; error?: string }

export function resolveTheme(themes: Theme[], preference: string, dark: boolean): Theme {
  const requested = preference === "system" ? (dark ? "dark" : "light") : preference;
  return themes.find(theme => theme.id === requested)
    ?? themes.find(theme => theme.colorScheme === (dark ? "dark" : "light")) ?? themes[0]!;
}

/** WebKit's Apple system font can claim CJK coverage while drawing missing glyphs.
 * This local face precedes only that system stack and contains no Latin glyphs.
 * Keep this function self-contained for the pre-module theme bootstrap. */
export function applyFontFamily(value: string, doc: Document = document): string {
  if (!/^\s*["']?-apple-system["']?\s*(?:,|$)/i.test(value)) return value;
  let fonts = doc.querySelector<HTMLStyleElement>("style[data-worka-system-fonts]");
  if (!fonts) {
    fonts = doc.createElement("style");
    fonts.dataset.workaSystemFonts = "";
    // CJK punctuation, ideographs and full-width forms; western punctuation and
    // Latin text continue to use the original theme stack on every platform.
    const range = "U+3000-303F,U+3400-4DBF,U+4E00-9FFF,U+F900-FAFF,U+FF00-FFEF";
    fonts.textContent = [["100 400", "Regular"], ["500", "Medium"], ["600 900", "Semibold"]]
      .map(([weight, face]) => `@font-face{font-family:'Worka CJK System';src:local('PingFangSC-${face}');font-weight:${weight};unicode-range:${range}}`).join("");
    doc.head.prepend(fonts);
  }
  return "'Worka CJK System', " + value;
}

export function applyTheme(theme: Theme, doc: Document = document, scope: "host" | "note" = "host", fontFamily = applyFontFamily): void {
  const root = doc.documentElement;
  const previous = (root.dataset.workaTokens ?? "").split(" ").filter(Boolean);
  for (const key of previous) root.style.removeProperty("--" + key);
  for (const [key, value] of Object.entries(theme.tokens))
    root.style.setProperty("--" + key, key === "font-family" ? fontFamily(value, doc) : value);
  root.dataset.workaTokens = Object.keys(theme.tokens).join(" ");
  root.dataset.theme = theme.colorScheme;
  root.dataset.workaTheme = theme.id;
  root.style.colorScheme = theme.colorScheme;
  root.style.fontFamily = "var(--font-family)";
  if (doc.body) doc.body.style.fontFamily = "var(--font-family)";
  root.style.color = "var(--foreground)";
  doc.querySelector('meta[name="theme-color"]')?.setAttribute("content", theme.tokens.background!);
}

/** Include the font dependency explicitly; works with bundled/minified names too. */
export function themeApplicationSource(): string {
  return `(theme,doc,scope)=>(${applyTheme.toString()})(theme,doc,scope,${applyFontFamily.toString()})`;
}

export function getTheme(): Theme | undefined {
  return (globalThis as typeof globalThis & { __WORKA_THEME__?: Theme }).__WORKA_THEME__;
}
export function subscribeTheme(listener: (theme: Theme) => void): () => void {
  const handler = (event: Event) => listener((event as CustomEvent<Theme>).detail);
  globalThis.addEventListener("worka-theme", handler);
  return () => globalThis.removeEventListener("worka-theme", handler);
}

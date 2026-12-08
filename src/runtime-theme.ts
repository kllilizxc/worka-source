import { IFRAME_BRIDGE_VERSION } from '@dsh-workbench/runtime/internal';
import { themeApplicationSource } from '@dsh-workbench/runtime/internal';

/** Runs before author modules; also upgrades existing activated HTML. */
export function injectRuntimeTheme(html: string): string {
  const script = `<script data-worka-theme-bridge>(()=>{
    const url = new URL(location.href), token = url.searchParams.get('token'), origin = url.searchParams.get('origin');
    if (!token) return;
    document.documentElement.style.visibility = 'hidden';
    const apply = ${themeApplicationSource()};
    addEventListener('message', event => {
      const m = event.data;
      if (event.source !== parent || (origin && event.origin !== origin) || m?.bridge !== 'dsh-workbench-parent' || m.version !== ${IFRAME_BRIDGE_VERSION} || m.token !== token || !['init','theme'].includes(m.kind) || !m.theme) return;
      apply(m.theme, document, "note"); globalThis.__WORKA_THEME__ = m.theme;
      document.documentElement.style.visibility = '';
      dispatchEvent(new CustomEvent('worka-theme', {detail:m.theme}));
    });
  })()</script>`;
  if (html.includes('data-worka-theme-bridge')) return html.replace(/<script\b[^>]*data-worka-theme-bridge[^>]*>[\s\S]*?<\/script>/, script);
  return html.includes('<head>') ? html.replace('<head>', '<head>' + script) : script + html;
}

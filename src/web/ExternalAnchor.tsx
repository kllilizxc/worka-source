import { useHostLocale } from './locales';
import { ui } from './ui-copy';
import { useContext, type ReactNode } from 'react';
import { externalHref } from './external-link';
import { unopenableWorkbenchLink, workbenchPageUrl } from '../workbench-page-link';
import { NoteNavigation } from './runtime-contexts';

/** Markdown links use the workbench router or open safe external URLs beside the canvas. */
export function ExternalAnchor({ href, children }: { href?: string; children?: ReactNode }) {
  useHostLocale();
  const openHref = useContext(NoteNavigation)?.openHref;
  const internal = href && typeof location !== 'undefined' ? workbenchPageUrl(href, location.href) : null;
  if (internal) return <a href={internal} onClick={openHref && (event => {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
    event.preventDefault();
    // The router presents navigation errors on the workbench.
    void openHref(internal).catch(() => {});
  })}>{children}</a>;
  if (href && typeof location !== 'undefined' && unopenableWorkbenchLink(href, location.href)) return <span>{children}</span>;
  const url = externalHref(href);
  if (!url) return <span>{children}</span>;
  return <a href={url} target="_blank" rel="noopener noreferrer" title={ui("在新标签页打开外部链接")}>{children} ↗</a>;
}

import { splitExternalLinks } from './external-link';
import { useHostLocale } from './locales';
import { ui } from './ui-copy';

/** Bare URLs inside one-line summaries stay clickable without the card's drag handler. */

export function LinkifiedText({ text }: { text: string }) {
  useHostLocale();
  return <>{splitExternalLinks(text).map((part, index) => part.href
    ? <a key={index} href={part.href} target="_blank" rel="noopener noreferrer" onClick={(event) => event.stopPropagation()} onPointerDown={(event) => event.stopPropagation()} title={ui("在新标签页打开外部链接")}>{part.text} ↗</a>
    : <span key={index}>{part.text}</span>)}</>;
}

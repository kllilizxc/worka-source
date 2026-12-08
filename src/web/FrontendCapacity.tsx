import { ui } from './ui-copy';
import { useHostLocale } from './locales';

/** Initialization is temporary; it never asks the user to discard another view. */
export function FrontendCapacity() {
  useHostLocale();
  return <div className="runtime-note-sleep" role="status" aria-busy="true"><span>{ui('正在加载')}</span></div>;
}

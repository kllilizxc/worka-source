/**
 * External-link rules for the workbench shell.
 *
 * Notes are sandboxed documents and the canvas is a single-page app, so every
 * external link must open beside the app instead of navigating it away. Widgets
 * that cannot rely on a native anchor click ask the host through
 * `ui.openExternal`; the host lands here.
 */

/** Only http(s) links may leave the workbench. */
export function externalHref(value: unknown, base?: string): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  try {
    const url = base ? new URL(trimmed, base) : new URL(trimmed);
    return url.protocol === "http:" || url.protocol === "https:" ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}

export interface OpenExternalTarget {
  document: Pick<Document, "createElement" | "body">;
  open?(url: string, target?: string, features?: string): unknown;
}

/**
 * Opens a validated link in a new browsing context.
 *
 * A real anchor click is used first: browsers treat it as a navigation rather
 * than a scripted popup, so it still works when the request crossed the note
 * bridge and the original click gesture is gone.
 */
export function openExternalUrl(value: unknown, target: OpenExternalTarget): boolean {
  const href = externalHref(value);
  if (!href) return false;
  const body = target.document.body;
  if (!body) return Boolean(target.open?.(href, "_blank", "noopener,noreferrer"));
  const anchor = target.document.createElement("a");
  anchor.href = href;
  anchor.target = "_blank";
  anchor.rel = "noopener noreferrer";
  anchor.style.display = "none";
  body.appendChild(anchor);
  try {
    anchor.click();
  } finally {
    anchor.remove();
  }
  return true;
}

const URL_PATTERN = /https?:\/\/[^\s<>"'`）)】\]]+/g;

/** Sentence punctuation belongs to the prose, not to the link. */
function trimTrailingPunctuation(value: string): string {
  return value.replace(/[.,;:!?、。]+$/, "");
}

/** Splits plain text so bare URLs inside note summaries stay followable. */
export function splitExternalLinks(text: string): { text: string; href?: string }[] {
  const parts: { text: string; href?: string }[] = [];
  let cursor = 0;
  for (const match of text.matchAll(URL_PATTERN)) {
    const index = match.index ?? 0;
    const raw = match[0];
    const candidate = trimTrailingPunctuation(raw);
    const trailing = raw.slice(candidate.length);
    if (index > cursor) parts.push({ text: text.slice(cursor, index) });
    const href = externalHref(candidate);
    parts.push(href ? { text: candidate, href } : { text: candidate });
    if (trailing) parts.push({ text: trailing });
    cursor = index + raw.length;
  }
  if (cursor < text.length) parts.push({ text: text.slice(cursor) });
  return parts;
}

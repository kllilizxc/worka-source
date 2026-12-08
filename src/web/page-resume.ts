export const PAGE_RESUME_EVENT = "dsh-workbench-page-resume";

/** Hidden pages skip invalidations and need reconciliation when visible again.
 * Focus alone is not staleness: visible pages keep receiving SSE, including
 * while DevTools, another application, or a child iframe owns input focus. */
export function watchPageResume(_win: Window, doc: Document, resume: () => void): () => void {
  let hidden = doc.visibilityState === "hidden";
  const visibility = () => {
    if (doc.visibilityState === "hidden") hidden = true;
    else if (hidden) { hidden = false; resume(); }
  };
  doc.addEventListener("visibilitychange", visibility);
  return () => doc.removeEventListener("visibilitychange", visibility);
}

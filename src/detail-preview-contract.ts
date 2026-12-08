/** Content identity the injected document and its owning host can both observe.
 * History entry keys and iframe generation tokens are intentionally transient. */
export function previewPresentation(route?: { pathname?: string; search?: string }, locale?: string, theme?: unknown) {
  return JSON.stringify([route?.pathname ?? '', route?.search ?? '', locale ?? '', theme ?? null]);
}

export const DETAIL_PREVIEW_PIXELS = 1_000_000;

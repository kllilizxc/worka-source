// Shared by the SDK loading view and the host HTML response.
export const WIDGET_LOADING_STYLES = `
.worka-widget-loading.worka-widget-loading {
  box-sizing: border-box; width: 100%; min-height: 100dvh; margin: 0;
  padding: 16px 20px; display: flex; flex-direction: column; justify-content: flex-start;
  background: var(--background, Canvas); color: var(--muted-foreground, GrayText);
  visibility: hidden; animation: worka-loading-reveal 0s 200ms forwards;
}
.worka-widget-loading.worka-widget-loading > .worka-widget-loading-heading {
  display: flex; align-items: center; justify-content: flex-end; gap: 8px; margin: 0; width: 100%;
  font: 400 12px/18px var(--font-family, system-ui); color: inherit;
}
.worka-widget-loading-title {
  display: flex; align-items: center; gap: 8px; min-width: 0; flex: 1; height: 22px;
}
.worka-widget-loading-badge {
  display: inline-grid; place-items: center; flex: none;
  width: 24px; height: 24px; border-radius: 999px;
  color: var(--muted-foreground, GrayText);
  background: color-mix(in srgb, var(--foreground, CanvasText) 5%, transparent);
}
.worka-widget-loading-badge.is-inline { background: transparent; }
.worka-widget-loading-sync { animation: worka-widget-sync-spin .9s linear infinite; }
@keyframes worka-loading-reveal { to { visibility: visible; } }
@keyframes worka-widget-sync-spin { to { transform: rotate(360deg); } }
.worka-widget-loading.worka-widget-loading[data-mode="compact"] {
  min-height: 100%; padding: 16px; color: var(--foreground, CanvasText);
}
.worka-widget-loading[data-mode="compact"] > .worka-widget-loading-heading { justify-content: space-between; min-width: 0; height: 22px; }
.worka-widget-loading[data-mode="compact"] .worka-widget-loading-title strong {
  overflow: hidden; font-size: 14px; font-weight: 600; line-height: 22px; text-overflow: ellipsis; white-space: nowrap;
}
.worka-widget-loading.worka-widget-loading[data-inline] { min-height: 0; padding: 8px; background: transparent; align-items: flex-end; }
@media (prefers-reduced-motion: reduce) { .worka-widget-loading-sync { animation: none; } }
`;

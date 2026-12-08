import { useSyncExternalStore } from 'react';

export type CornerStatusInsetMode = 'top-right' | 'top-bar';

/**
 * Detects a localized top-right corner camera and status stack (such as iPhone Duo's
 * outer 466x678 and inner 951x669 screens), where WebKit reports a wide right
 * safe-area inset with no top or left bezel inset on a full-height viewport.
 * Symmetric landscape phone insets remain full-height side safe areas.
 */
export function hasTopRightCornerStatus(input: {
  top: number;
  right: number;
  left: number;
  viewportHeight: number;
}): boolean {
  return Number.isFinite(input.right)
    && input.right >= 32
    && input.left < 16
    && input.top < 24
    && input.viewportHeight >= 520;
}

/**
 * Classifies localized top-right foldable camera/status clusters across orientations:
 * - `top-right`: vertical status strip reported as `safe-area-inset-right` (e.g. 466x678 / 951x669).
 * - `top-bar`: horizontal top-right status cluster reported as a tall `safe-area-inset-top`
 *   on wider portrait/landscape screens (>=481px, e.g. Duo inner portrait 669x951), where
 *   the left and centre of the top strip have no clock or notch. Regular phones (<=440px)
 *   and iPads (20–24px top status bar) are excluded.
 */
export function detectCornerStatusInset(input: {
  top: number;
  right: number;
  left: number;
  viewportWidth: number;
  viewportHeight: number;
}): CornerStatusInsetMode | null {
  if (hasTopRightCornerStatus(input)) return 'top-right';
  if (
    Number.isFinite(input.top)
    && input.top >= 48
    && input.left < 16
    && input.right < 32
    && Number.isFinite(input.viewportWidth)
    && input.viewportWidth >= 481
  ) {
    return 'top-bar';
  }
  return null;
}

const listeners = new Set<() => void>();

function notifyCornerStatusListeners() {
  for (const listener of listeners) listener();
}

function subscribeCornerStatus(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function readTopRightCornerStatus(): boolean {
  return typeof document !== 'undefined' && document.documentElement.getAttribute('data-corner-status') === 'top-right';
}

export function useTopRightCornerStatus(): boolean {
  return useSyncExternalStore(subscribeCornerStatus, readTopRightCornerStatus, () => false);
}

export function syncCornerStatusInset(
  root: HTMLElement,
  viewportHeight: number,
  viewportWidth?: number,
): boolean {
  const view = root.ownerDocument.defaultView;
  if (!view) return false;
  const style = view.getComputedStyle(root);
  const top = parseFloat(style.getPropertyValue('--worka-env-safe-top')) || 0;
  const right = parseFloat(style.getPropertyValue('--worka-env-safe-right')) || 0;
  const left = parseFloat(style.getPropertyValue('--worka-env-safe-left')) || 0;
  const resolvedWidth = viewportWidth ?? view.innerWidth ?? 0;
  const mode = detectCornerStatusInset({ top, right, left, viewportWidth: resolvedWidth, viewportHeight });
  let changed = false;
  if (mode) {
    if (root.getAttribute('data-corner-status') !== mode) {
      root.setAttribute('data-corner-status', mode);
      changed = true;
    }
  } else if (root.hasAttribute('data-corner-status')) {
    root.removeAttribute('data-corner-status');
    changed = true;
  }
  if (changed) notifyCornerStatusListeners();
  return mode !== null;
}

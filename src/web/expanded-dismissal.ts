export { BackdropGesture, type BackdropPointer } from '@dsh-workbench/runtime/internal';

export function frameLayoutHeight(mode: 'compact' | 'expanded', configured: number, actual: number, viewport: number) {
  return mode === 'compact' ? configured : actual > 0 ? actual : Math.max(32, Math.min(configured, viewport - 24));
}

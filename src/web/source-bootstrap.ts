import { parseWorkaSource, type WorkaSource } from '../worka-source-contract';
declare global { interface Window { __WORKA_SOURCE__?: WorkaSource } }
export function currentSource() { return typeof window === 'undefined' ? undefined : parseWorkaSource(window.__WORKA_SOURCE__); }
export function initialDesktopTarget() {
  if (typeof location === 'undefined') return undefined;
  const value = new URL(location.href).searchParams.get('desktop');
  return value && value.length <= 256 && !/[\u0000-\u001f]/.test(value) ? value : undefined;
}

export function currentSourceKind(): 'local' | 'cloud' | 'remote' {
  const source = currentSource(); if (source) return source.kind;
  if (typeof window === 'undefined' || typeof location === 'undefined') return 'local';
  return window.__WORKBENCH__?.remoteOwner || !['127.0.0.1', 'localhost', '[::1]'].includes(location.hostname) ? 'remote' : 'local';
}

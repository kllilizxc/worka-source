import { createContext, useContext } from 'react';
import type { CanvasDesktopHost } from './host';

export const CanvasHostContext = createContext<CanvasDesktopHost | null>(null);
export function useCanvasHost() {
  const host = useContext(CanvasHostContext);
  if (!host) throw new Error('The canvas desktop board needs its host');
  return host;
}

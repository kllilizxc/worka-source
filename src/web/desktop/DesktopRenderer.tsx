import { memo, useEffect, useState, useSyncExternalStore, type ReactNode } from 'react';
import { CanvasBoard } from '../CanvasBoard';
import type { CameraStore } from '../camera-store';
import { DesktopRendererContext, useDesktopRenderer, type BoardProps, type DesktopRenderer } from './context';
import type { PictureDesktop } from './PictureDesktop';
import { canvasDesktopEnabled } from './canvas/support';
import { narrowDesktop } from './narrow-desktop';

/** The DOM board and its page-level frontends and motion. */
const domRenderer: DesktopRenderer = { kind: 'dom', Board: CanvasBoard };

export type DesktopRendererProps = { cameraStore: CameraStore; children: ReactNode; onError?: (message: string) => void };

export function DomDesktop({ children }: { children: ReactNode }) {
  return <DesktopRendererContext.Provider value={domRenderer}>{children}</DesktopRendererContext.Provider>;
}

/** The picture presenter is a wide-layout optimization. A breakpoint crossing
 * replaces the renderer subtree, including its note frontends. */
let preloadedPictureDesktop: typeof PictureDesktop | undefined;
const preloadPictureDesktop = () => import('./PictureDesktop').then(module => {
  preloadedPictureDesktop = module.PictureDesktop;
  return module.PictureDesktop;
});
if (typeof window !== 'undefined' && !narrowDesktop.matches() && canvasDesktopEnabled()) {
  void preloadPictureDesktop().catch(() => {});
}

export function DesktopRendererProvider({ cameraStore, children, onError }: DesktopRendererProps) {
  const [canvas] = useState(canvasDesktopEnabled);
  const narrow = useSyncExternalStore(narrowDesktop.subscribe, narrowDesktop.matches, narrowDesktop.matches);
  const [Picture, setPicture] = useState<typeof PictureDesktop | null | undefined>(() => preloadedPictureDesktop);
  useEffect(() => {
    if (!canvas || narrow || Picture !== undefined) return;
    let current = true;
    void preloadPictureDesktop().then(component => {
      if (current) setPicture(() => component);
    }, error => {
      if (!current) return;
      console.warn('Canvas presenter module could not load; using DOM desktop.', error);
      setPicture(null);
    });
    return () => { current = false; };
  }, [canvas, narrow, Picture]);
  if (canvas && !narrow) {
    if (Picture === undefined) return <div className="desktop-canvas" aria-hidden="true" />;
    if (Picture) return <Picture cameraStore={cameraStore} onError={onError}>{children}</Picture>;
  }
  return <DomDesktop>{children}</DomDesktop>;
}

export const DesktopBoard = memo(function DesktopBoard(props: BoardProps) {
  const Board = useDesktopRenderer()?.Board ?? CanvasBoard;
  return <Board {...props} />;
});

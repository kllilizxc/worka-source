import { useEffect, useRef, useState } from 'react';
import { CanvasDesktopProvider } from './canvas/renderer';
import { CanvasDesktopHost } from './canvas/host';
import { DomDesktop, type DesktopRendererProps } from './DesktopRenderer';

/** Admit the bitmap presenter only after its real worker has drawn a test pixel.
 * The regular desktop is mounted once if any startup stage fails. */
export function PictureDesktop({ cameraStore, children, onError }: DesktopRendererProps) {
  const [presenter, setPresenter] = useState<CanvasDesktopHost | null>();
  const [generation, setGeneration] = useState(0);
  const restarts = useRef(0);
  const report = useRef(onError); report.current = onError;
  useEffect(() => {
    let active = true, ready = false, host: CanvasDesktopHost | undefined;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    let healthyTimer: ReturnType<typeof setTimeout> | undefined;
    const fail = (message: string) => {
      if (!active) return;
      active = false;
      clearTimeout(deadline);
      clearTimeout(healthyTimer);
      host?.dispose();
      // If iOS/mobile reclaimed WebGL while backgrounded after a healthy startup,
      // spin up a fresh WebGL presenter before ever degrading to DOM desktop.
      if (ready && restarts.current < 3) {
        restarts.current += 1;
        setPresenter(undefined);
        setGeneration(value => value + 1);
        return;
      }
      console.warn('Canvas presenter failed; using DOM desktop.', message);
      setPresenter(null);
      if (ready) report.current?.(message);
    };
    const armTimeout = () => {
      clearTimeout(deadline);
      if (active && !ready && !document.hidden) {
        deadline = setTimeout(() => fail('Canvas presenter startup timed out before its first frame'), 5000);
      }
    };
    try {
      host = new CanvasDesktopHost(document, cameraStore.getSnapshot(), fail);
      const release = host.onMessage(message => {
        if (!active || message.kind !== 'presenter-ready') return;
        clearTimeout(deadline);
        release();
        ready = true;
        setPresenter(host);
        healthyTimer = setTimeout(() => { restarts.current = 0; }, 5000);
      });
      document.addEventListener('visibilitychange', armTimeout);
      armTimeout();
    } catch (cause) {
      fail('Canvas presenter startup: ' + String(cause));
    }
    return () => {
      active = false; clearTimeout(deadline); clearTimeout(healthyTimer);
      document.removeEventListener('visibilitychange', armTimeout);
      host?.dispose();
    };
  }, [cameraStore, generation]);
  if (presenter === undefined) return <div className="desktop-canvas" aria-hidden="true" />;
  if (!presenter) return <DomDesktop>{children}</DomDesktop>;
  return <CanvasDesktopProvider cameraStore={cameraStore} presenter={presenter}>{children}</CanvasDesktopProvider>;
}

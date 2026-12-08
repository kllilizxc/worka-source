import { useEffect, useRef, type CSSProperties, type PointerEvent as ReactPointerEvent } from 'react';
import { mobilePullIntent, type MobilePull, type MobilePullEnd } from './mobile-edge-gesture';
import { acknowledgeMobileGesture } from './MobileGestureHint';
import './mobile-edge-swipe.css';

export { shouldDismissMobilePull } from './mobile-edge-gesture';
export type { MobilePull, MobilePullEnd } from './mobile-edge-gesture';
export type MobileEdgeSwipeProps = {
  active?: boolean;
  className?: string;
  style?: CSSProperties;
  onStart: () => boolean | void;
  onMove: (gesture: MobilePull) => void;
  onEnd: (gesture: MobilePullEnd) => void;
};
type Contact = { id: number; x: number; y: number; target: HTMLElement; accepted: boolean; rejected: boolean;
  distance: number; velocity: number; samples: Array<{ y: number; at: number }> };

/** Place in the host's side gutters, outside the reading surface. Reserve their
 * panning for the drag; pinch zoom and body scrolling remain native. */
export function MobileEdgeSwipe({ active = true, className = '', style, ...callbacks }: MobileEdgeSwipeProps) {
  const latest = useRef(callbacks); latest.current = callbacks;
  const contact = useRef<Contact | undefined>(undefined);
  const cancel = useRef(() => {});
  useEffect(() => {
    const end = (cancelled: boolean) => {
      const current = contact.current;
      contact.current = undefined;
      if (!current) return;
      if (current.target.hasPointerCapture?.(current.id)) current.target.releasePointerCapture(current.id);
      if (current.accepted) latest.current.onEnd({ distance: current.distance, velocity: current.velocity, cancelled });
    };
    cancel.current = () => end(true);
    const move = (event: PointerEvent) => {
      const current = contact.current;
      if (!current || current.id !== event.pointerId || current.rejected) return;
      const dy = event.clientY - current.y;
      const intent = current.accepted ? 'accept' : mobilePullIntent(event.clientX - current.x, dy);
      if (intent === 'reject') { current.rejected = true; return; }
      if (intent !== 'accept') return;
      if (!current.accepted) {
        if (latest.current.onStart() === false) { current.rejected = true; return; }
        current.accepted = true;
        acknowledgeMobileGesture();
        // Capture only once direction and the current top surface agree.
        if (event.type === 'pointermove') current.target.setPointerCapture?.(event.pointerId);
      }
      event.preventDefault();
      current.distance = Math.max(0, dy);
      const last = current.samples.at(-1)!;
      const step = event.clientY - last.y;
      if (Math.abs(step) >= 0.5) {
        // A deliberate >=3px upward reversal discards the earlier downstroke; tiny lift jitter does not.
        if (step * current.velocity < 0 && Math.abs(step) >= 3) current.samples = [last];
        current.samples.push({ y: event.clientY, at: event.timeStamp });
        while (current.samples.length > 2 && event.timeStamp - current.samples[0]!.at > 90) current.samples.shift();
        const first = current.samples[0]!;
        current.velocity = event.timeStamp > first.at ? (event.clientY - first.y) / (event.timeStamp - first.at) * 1000 : 0;
      }
      latest.current.onMove({
        distance: current.distance,
        velocity: current.velocity,
        driftX: event.clientX - current.x,
        startX: current.x,
      });
    };
    const finish = (event: PointerEvent) => {
      const current = contact.current;
      if (!current || current.id !== event.pointerId) return;
      const pausedBeforeEnd = event.timeStamp - current.samples.at(-1)!.at > 110;
      // Browsers can coalesce a significant final move into pointerup; ignore sub-3px thumb-lift centroid roll.
      const coalescedMove = event.type === 'pointerup' && (!current.accepted || Math.abs(event.clientY - current.samples.at(-1)!.y) >= 3);
      if (coalescedMove) move(event);
      if (current.accepted) {
        event.preventDefault();
        if (!coalescedMove && pausedBeforeEnd) current.velocity = 0;
      }
      end(event.type !== 'pointerup');
    };
    const secondContact = (event: PointerEvent) => {
      if (contact.current && contact.current.id !== event.pointerId) end(true);
    };
    window.addEventListener('pointermove', move, { passive: false });
    window.addEventListener('pointerup', finish);
    window.addEventListener('pointercancel', finish);
    window.addEventListener('lostpointercapture', finish);
    window.addEventListener('pointerdown', secondContact, true);
    window.addEventListener('blur', cancel.current);
    return () => {
      end(true);
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', finish);
      window.removeEventListener('pointercancel', finish);
      window.removeEventListener('lostpointercapture', finish);
      window.removeEventListener('pointerdown', secondContact, true);
      window.removeEventListener('blur', cancel.current);
    };
  }, []);
  useEffect(() => { if (!active) cancel.current(); }, [active]);
  const start = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!active || event.button !== 0 || event.isPrimary === false || contact.current) return;
    contact.current = { id: event.pointerId, x: event.clientX, y: event.clientY, target: event.currentTarget,
      accepted: false, rejected: false, distance: 0, velocity: 0, samples: [{ y: event.clientY, at: event.timeStamp }] };
  };
  return <div className={`mobile-edge-swipe ${className}`} style={style} hidden={!active} aria-hidden="true">
    {(['left', 'right'] as const).map(side => <div key={side} className={`mobile-edge-swipe-rail is-${side}`} onPointerDown={start}
      onClick={event => { event.preventDefault(); event.stopPropagation(); }} />)}
  </div>;
}

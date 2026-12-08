import { useEffect, useLayoutEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { Pin } from 'lucide-react';

export type PinFlightRect = {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
};

export type PinFlightSpec = {
  readonly id: string;
  readonly kind: 'image' | 'message';
  readonly title: string;
  readonly snippet?: string;
  readonly imageSrc?: string;
  readonly revokeImageSrc?: boolean;
  readonly from: PinFlightRect;
  readonly to: PinFlightRect;
};

const FLIGHT_DURATION_MS = 460;
const FADE_DURATION_MS = 180;
const RING_DURATION_MS = 560;

export function PinFlightOverlay({
  flight,
  onComplete,
}: {
  flight: PinFlightSpec | null;
  onComplete: (id: string) => void;
}) {
  const cardRef = useRef<HTMLDivElement | null>(null);
  const ringRef = useRef<HTMLDivElement | null>(null);
  const onCompleteRef = useRef(onComplete);
  onCompleteRef.current = onComplete;

  useEffect(() => {
    if (!flight?.revokeImageSrc || !flight.imageSrc) return;
    const url = flight.imageSrc;
    return () => { URL.revokeObjectURL(url); };
  }, [flight?.id, flight?.imageSrc, flight?.revokeImageSrc]);

  useLayoutEffect(() => {
    if (!flight) return;
    const reduced = typeof window !== 'undefined'
      && window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches === true;
    const card = cardRef.current;
    const ring = ringRef.current;
    let cancelled = false;
    const animations: Animation[] = [];
    let fallbackTimer: ReturnType<typeof setTimeout> | undefined;

    const finish = () => {
      if (cancelled) return;
      cancelled = true;
      onCompleteRef.current(flight.id);
    };

    const pulseRing = () => {
      if (!ring || typeof ring.animate !== 'function') {
        fallbackTimer = setTimeout(finish, 260);
        return;
      }
      const ringAnim = ring.animate(
        [
          { opacity: 0, transform: 'scale(0.96)' },
          { opacity: 0.9, transform: 'scale(1.02)', offset: 0.35 },
          { opacity: 0, transform: 'scale(1.06)' },
        ],
        { duration: RING_DURATION_MS, easing: 'cubic-bezier(0.22, 1, 0.36, 1)', fill: 'forwards' },
      );
      animations.push(ringAnim);
      void ringAnim.finished.then(finish, finish);
    };

    if (reduced || !card || typeof card.animate !== 'function') {
      if (card) card.style.opacity = '0';
      pulseRing();
      return () => {
        cancelled = true;
        clearTimeout(fallbackTimer);
        for (const anim of animations) anim.cancel();
      };
    }

    const fromCenterX = flight.from.left + flight.from.width / 2;
    const fromCenterY = flight.from.top + flight.from.height / 2;
    const toCenterX = flight.to.left + flight.to.width / 2;
    const toCenterY = flight.to.top + flight.to.height / 2;
    const dx = fromCenterX - toCenterX;
    const dy = fromCenterY - toCenterY;
    const sx = Math.max(0.28, Math.min(2.2, flight.from.width / Math.max(1, flight.to.width)));
    const sy = Math.max(0.28, Math.min(2.2, flight.from.height / Math.max(1, flight.to.height)));
    const midDx = dx * 0.42;
    const midDy = dy * 0.42 - Math.min(36, Math.max(14, Math.hypot(dx, dy) * 0.08));
    const midSx = (sx + 1) / 2 * 1.04;
    const midSy = (sy + 1) / 2 * 1.04;

    const flyAnim = card.animate(
      [
        {
          transform: `translate3d(${dx}px, ${dy}px, 0) scale(${sx}, ${sy})`,
          opacity: 0.96,
        },
        {
          transform: `translate3d(${midDx}px, ${midDy}px, 0) scale(${midSx}, ${midSy})`,
          opacity: 1,
          offset: 0.45,
        },
        {
          transform: 'translate3d(0px, 0px, 0) scale(1, 1)',
          opacity: 1,
        },
      ],
      { duration: FLIGHT_DURATION_MS, easing: 'cubic-bezier(0.22, 1, 0.36, 1)', fill: 'forwards' },
    );
    animations.push(flyAnim);

    void flyAnim.finished.then(() => {
      if (cancelled) return;
      pulseRing();
      const fadeAnim = card.animate(
        [{ opacity: 1 }, { opacity: 0 }],
        { duration: FADE_DURATION_MS, easing: 'ease-out', fill: 'forwards' },
      );
      animations.push(fadeAnim);
    }, finish);

    return () => {
      cancelled = true;
      clearTimeout(fallbackTimer);
      for (const anim of animations) anim.cancel();
    };
  }, [flight]);

  if (!flight || typeof document === 'undefined') return null;

  const boxStyle = {
    left: `${flight.to.left}px`,
    top: `${flight.to.top}px`,
    width: `${flight.to.width}px`,
    height: `${flight.to.height}px`,
  };

  return createPortal(
    <div className="pin-flight-layer" aria-hidden="true">
      <div ref={ringRef} className="pin-flight-landing-ring" style={boxStyle} />
      <div ref={cardRef} className="pin-flight-card" data-kind={flight.kind} style={boxStyle}>
        {flight.kind === 'image' && flight.imageSrc ? (
          <img src={flight.imageSrc} alt="" className="pin-flight-image" />
        ) : (
          <div className="pin-flight-message">
            <div className="pin-flight-meta">
              <Pin size={12} aria-hidden="true" />
              <span>{flight.title}</span>
            </div>
            {flight.snippet && <p className="pin-flight-snippet">{flight.snippet}</p>}
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
}

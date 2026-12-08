import { useEffect, useRef, type RefObject } from 'react';
import {
  installExpandedNotePull,
  NOTE_EXPANDED_PULL_EVENT,
  type ExpandedNotePullDetail,
  type ExpandedNotePullPhase,
} from '../expanded-note-pull';
import type { MobilePull, MobilePullEnd } from './mobile-edge-gesture';
import { acknowledgeMobileGesture } from './MobileGestureHint';

type PullCallbacks = {
  onStart: () => boolean | void;
  onMove: (gesture: MobilePull) => void;
  onEnd: (gesture: MobilePullEnd) => void;
};

type PullSession = {
  pointerId: number;
  originX: number;
  originY: number;
  distance: number;
  velocity: number;
  samples: Array<{ y: number; at: number }>;
};

export function useExpandedNotePull(
  noteId: string,
  active: boolean,
  surfaceRef: RefObject<HTMLElement | null>,
  callbacks: PullCallbacks,
) {
  const latest = useRef({ active, noteId, callbacks });
  latest.current = { active, noteId, callbacks };
  const sessionRef = useRef<PullSession | undefined>(undefined);

  useEffect(() => {
    const drive = (phase: ExpandedNotePullPhase, pointerId: number, x: number, y: number, at: number): boolean => {
      const { active: isActive, callbacks: handlers } = latest.current;
      if (phase === 'start') {
        if (!isActive || sessionRef.current) return false;
        if (handlers.onStart() === false) return false;
        acknowledgeMobileGesture();
        sessionRef.current = {
          pointerId,
          originX: x,
          originY: y,
          distance: 0,
          velocity: 0,
          samples: [{ y, at }],
        };
        return true;
      }
      const current = sessionRef.current;
      if (!current || current.pointerId !== pointerId) return false;
      if (phase === 'move') {
        current.distance = Math.max(0, y - current.originY);
        const last = current.samples.at(-1)!;
        const step = y - last.y;
        if (Math.abs(step) >= 0.5) {
          if (step * current.velocity < 0 && Math.abs(step) >= 3) current.samples = [last];
          current.samples.push({ y, at });
          while (current.samples.length > 2 && at - current.samples[0]!.at > 90) current.samples.shift();
          const first = current.samples[0]!;
          current.velocity = at > first.at ? (y - first.y) / (at - first.at) * 1000 : 0;
        }
        handlers.onMove({
          distance: current.distance,
          velocity: current.velocity,
          driftX: x - current.originX,
          startX: current.originX,
        });
        return true;
      }
      sessionRef.current = undefined;
      const pausedBeforeEnd = at - current.samples.at(-1)!.at > 110;
      if (phase === 'end' && Math.abs(y - current.samples.at(-1)!.y) >= 3) {
        current.distance = Math.max(0, y - current.originY);
        const last = current.samples.at(-1)!;
        if ((y - last.y) * current.velocity < 0) current.samples = [last];
        current.samples.push({ y, at });
        while (current.samples.length > 2 && at - current.samples[0]!.at > 90) current.samples.shift();
        const first = current.samples[0]!;
        current.velocity = at > first.at ? (y - first.y) / (at - first.at) * 1000 : 0;
        handlers.onMove({
          distance: current.distance,
          velocity: current.velocity,
          driftX: x - current.originX,
          startX: current.originX,
        });
      } else if (phase === 'end' && pausedBeforeEnd) {
        current.velocity = 0;
      }
      handlers.onEnd({ distance: current.distance, velocity: current.velocity, cancelled: phase !== 'end' });
      return true;
    };

    const onIframePull = (event: Event) => {
      const detail = (event as CustomEvent<ExpandedNotePullDetail>).detail;
      if (!detail || detail.noteId !== latest.current.noteId) return;
      drive(detail.phase, detail.pointerId, detail.x, detail.y, detail.at);
    };

    window.addEventListener(NOTE_EXPANDED_PULL_EVENT, onIframePull);
    const surface = surfaceRef.current;
    const hostPull = surface
      ? installExpandedNotePull(surface, {
          enabled: () => latest.current.active,
          emit: (phase, point) => drive(phase, point.pointerId, point.x, point.y, performance.now()),
        })
      : undefined;

    return () => {
      window.removeEventListener(NOTE_EXPANDED_PULL_EVENT, onIframePull);
      hostPull?.dispose();
      const pending = sessionRef.current;
      sessionRef.current = undefined;
      if (pending) {
        latest.current.callbacks.onEnd({ distance: pending.distance, velocity: pending.velocity, cancelled: true });
      }
    };
  }, [noteId, surfaceRef]);

  useEffect(() => {
    if (active || !sessionRef.current) return;
    const pending = sessionRef.current;
    sessionRef.current = undefined;
    latest.current.callbacks.onEnd({ distance: pending.distance, velocity: pending.velocity, cancelled: true });
  }, [active]);
}

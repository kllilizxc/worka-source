import type { DetailPreviews } from './canvas/detail-previews';
import { createContext, memo, useContext, useLayoutEffect, useState, type ComponentProps, type ComponentType, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { CanvasBoard } from '../CanvasBoard';
import type { CanvasCardPictures, CardStatusPriority } from './canvas/card-pictures';
import type { CanvasNoteResidency } from './canvas/note-residency';
import type { NoteTagLaunch } from '../note-surface-motion';

export type BoardProps = ComponentProps<typeof CanvasBoard>;

/** What the expanded-note controller drives. `NoteExpandMotion` is the DOM implementation. */
export type DetailMotion = {
  readonly pullDistance: number;
  go(open: boolean, afterClose?: () => void, prepared?: () => void): void;
  beginPull(): boolean;
  movePull(distance: number, velocity: number, driftX?: number, startX?: number): void;
  cancelPull(velocity?: number, settled?: () => void): void;
  resetPull(): void;
  dispose(): void;
};
export type DetailMotionOptions = { reducedMotion: () => boolean; dismiss: () => void };

export type IdentityMotionHooks = {
  onStart?: () => void; onEnd?: (landed: boolean) => void; retarget?: () => void;
  /** The canvas circle is a moment from landing (once per flight): anything that must start with the landing is staged now. */
  onLanding?: () => void;
  prepareLaunch?: () => NoteTagLaunch | undefined; noteId?: string; sessionId?: string; startedAt?: number; seatBefore?: { x: number; y: number; width: number; height: number }; reveal?: boolean; switching?: boolean;
  /** Distance the seat still has to travel while the composer's reveal settles; the flight targets the settled seat. */
  seatShift?: () => number | undefined;
  /** The same conversation changes view in place: its DOM reveal is the only motion, never a worker picture. */
  inPlace?: boolean;
};
export type IdentityExitPresenter = (element: HTMLElement, rect: { x: number; y: number; width: number; height: number }, pivot: { x: number; y: number }, flying: boolean, onEnd: () => void, liveDuration?: number, seat?: HTMLElement | null, destination?: { x: number; y: number }) => () => void;
export type IdentityMotion = {
  /** Whether the home bubble animates while its identity is in flight. */
  readonly animateHome?: boolean;
  captureSeat?(icon: HTMLElement): { x: number; y: number; width: number; height: number };
  beginReplacement?(key?: string): void;
  endReplacement?(): void;
  preflightSeat?(key: string, dx: number, startedAt?: number): void;
  /** Resolve whether a target replaces a still-visible conversation. */
  isSwitching?(previous: { key: string; noteId?: string } | undefined, key: string, noteId?: string): boolean;
  move(icon: HTMLElement, origin: { x: number; y: number }, reduced: boolean, hooks?: IdentityMotionHooks): void;
  reseat(update: () => void): void;
  cancel(): void;
  /** Bind renderer-owned native motion policy to the panel's current frame. */
  bindNativeFrame?(frame: () => HTMLIFrameElement | null): void;
  rebindNativeFrame?(): void;
  /** Present a conversation change whose origin has no flying identity. */
  switchWithoutFlight?(reduced: boolean): void;
  /** Carry a landed tag's unfold without animating the conversation surface. */
  presentArrival?(tag: HTMLElement, startedAt?: number): boolean;
  /** Present this panel's own departing identity, including an in-flight predecessor. */
  departIdentity?: IdentityExitPresenter;
};

/**
 * One way of drawing the desktop. The DOM board is the baseline: every member
 * after `Board` is an extension point, and a renderer that leaves one out keeps
 * the page's existing behaviour for it.
 */
export type DesktopRenderer = {
  readonly kind: 'dom' | 'canvas';
  /** Draws the compact notes and owns world gestures. */
  readonly Board: ComponentType<BoardProps>;
  /** Parent for the resident note frontends, instead of the page's frontend layer. */
  readonly frontendLayer?: HTMLElement;
  /** Canvas may park idle offscreen views once their picture is saved. */
  readonly compactResidency?: CanvasNoteResidency;
  readonly cardPictures?: CanvasCardPictures;
  readonly detailPreviews?: DetailPreviews;
  /** Called for each resident frontend shell while it is mounted. */
  registerFrontend?(noteId: string, shell: HTMLElement): () => void;
  /** Parent for a full-viewport layer (the page's controls, an expanded note's dialog, the conversation), instead of the page. */
  overlaySurface?(id: string, role: OverlayRole): OverlaySurface;
  createDetailMotion?(noteId: string, layer: HTMLElement, options: DetailMotionOptions): DetailMotion;
  /** Supply the blurred desktop beneath the live embedded composer's material, peek glass and Home reading sheet. */
  bindComposerBackdrop?(aperture: HTMLElement, peekAperture?: HTMLElement, sheetAperture?: HTMLElement): (() => void) | undefined;
  readonly pictureIdentity?: boolean;
  createIdentityMotion?(): IdentityMotion;
  /** Keep the outgoing conversation live until its presenter has moved it away. */
  beginConversationExit?(owner: string, onExited: () => void): () => void;
  /** Bring the retained conversation back if its requested replacement was withdrawn. */
  restoreConversationExit?(owner: string): void;
  /** Drop a parked outgoing conversation when it closes without replacement. */
  discardConversationExit?(owner: string): void;
  /** Presents the composer's colour wave without animating its live DOM. */
  presentComposerTint?(icon: HTMLElement, tint: HTMLElement, duration: number, from: { color: string; opacity: number }, onComplete: () => void): (() => void) | undefined;
};
/** A host-owned view has no iframe pixels of its own. Show its status on the card. */
export function useCardStatus(noteId: string, status?: string, priority: CardStatusPriority = 'runtime') {
  const pictures = useDesktopRenderer()?.cardPictures;
  const [owner] = useState(() => ({}));
  useLayoutEffect(() => { pictures?.setStatus(noteId, owner, status, priority); }, [pictures, noteId, owner, status, priority]);
  useLayoutEffect(() => () => pictures?.setStatus(noteId, owner), [pictures, noteId, owner]);
}

/** Stacked as the page stacks them: the controls, an open note, the conversation. */
export type OverlayRole = 'chrome' | 'detail' | 'chat';
/** Claimed while mounted; `retain` returns its release. */
export type OverlaySurface = { readonly element: HTMLElement; retain(): () => void };

export const DesktopRendererContext = createContext<DesktopRenderer | null>(null);
export function useDesktopRenderer() { return useContext(DesktopRendererContext); }

/** The renderer's container for a full-viewport layer, if it supplies one. */
export function useOverlaySurface(id: string, role: OverlayRole) {
  const renderer = useDesktopRenderer();
  const [binding, setBinding] = useState<{ renderer: DesktopRenderer | null; id: string; role: OverlayRole; surface?: OverlaySurface }>();
  useLayoutEffect(() => {
    if (!renderer?.overlaySurface) return;
    const surface = renderer.overlaySurface(id, role);
    const release = surface.retain();
    setBinding({ renderer, id, role, surface });
    return release;
  }, [renderer, id, role]);
  return binding?.renderer === renderer && binding.id === id && binding.role === role ? binding.surface?.element : undefined;
}

/** Renders a full-viewport layer into the renderer's surface, or in place. */
export const OverlayPortal = memo(function OverlayPortal({ id, role, children }: { id: string; role: OverlayRole; children: ReactNode }) {
  const renderer = useDesktopRenderer();
  const surface = useOverlaySurface(id, role);
  if (renderer?.overlaySurface && !surface) return null;
  return surface ? createPortal(children, surface) : <>{children}</>;
});

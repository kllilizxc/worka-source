import { memo, useLayoutEffect, useRef, type ReactNode } from 'react';
import { useDesktopRenderer } from './desktop/context';

/** Canvas-sampling material lives outside the transparent native conversation frame. The composer is two sides,
 * each shown on its own half of the centre: a plate (blur, shadow) under a face (fill, tint). Its width changes only by
 * moving them, the same way the native controls move, so every piece rides one kind of motion on one clock. */
export const NativeConversationMaterial = memo(function NativeConversationMaterial({ live, desktop, children }: { live: boolean; desktop?: boolean; children?: ReactNode }) {
  const renderer = useDesktopRenderer();
  const board = useRef<HTMLDivElement>(null);
  const peek = useRef<HTMLDivElement>(null);
  const sheet = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (desktop && board.current) return renderer?.bindComposerBackdrop?.(board.current, peek.current ?? undefined, sheet.current ?? undefined);
  }, [desktop, renderer]);
  return <>
    <div ref={peek} className="native-conversation-peek-glass" aria-hidden="true" />
    <div ref={sheet} className="native-conversation-sheet-glass" aria-hidden="true" />
    {/* Sibling filters sample the desk before the tint; nesting them under its
        animated opacity would stop them at a new backdrop root. */}
    {(['soft', 'medium', 'strong'] as const).map(strength =>
      <div key={strength} className="native-conversation-sheet-blur" data-strength={strength} aria-hidden="true" />)}
    <div className="native-conversation-dome" aria-hidden="true" />
    <div className="native-conversation-dome-solid" aria-hidden="true" />
    <div className="native-conversation-halo" aria-hidden="true" />
    {(['todo', 'queue'] as const).map(kind =>
      <div key={kind} className="native-conversation-dock-material" data-native-dock-material={kind} data-live={live || undefined} aria-hidden="true" />)}
    <div data-live={live || undefined} className="native-conversation-composer-material" aria-hidden="true">
      {renderer?.bindComposerBackdrop && <div className="native-conversation-board-start" data-side="start">
        <div className="native-conversation-board-end"><div ref={board} className="native-conversation-board-glass" /></div>
      </div>}
      {(['start', 'end'] as const).map(side => <div key={side} className="native-conversation-composer-half" data-side={side}>
        <div className="native-conversation-composer-plate" data-side={side} />
      </div>)}
      {(['start', 'end'] as const).map(side => <div key={side} className="native-conversation-composer-half" data-side={side}>
        <div className="native-conversation-composer-face" data-side={side}>
          <div className="native-conversation-composer-tint" />
          <div className="native-conversation-composer-tint" data-tint-wave="" />
        </div>
      </div>)}
      {children}
    </div>
  </>;
});

/** Outside presses dismiss history; CSS stacking keeps visible workbench controls interactive above this sheet without
 * `elementsFromPoint` polling or full-screen `polygon(evenodd)` clip-path masks. */
export function NativeConversationBackdrop({ onCollapse }: { onCollapse(pointerType?: string): void }) {
  return <div className="native-conversation-backdrop" aria-hidden="true" onPointerDown={event => {
    event.preventDefault();
    if (event.pointerType === 'touch' && typeof window !== 'undefined') {
      const swallowTouchClick = (clickEvent: MouseEvent) => {
        clickEvent.preventDefault();
        clickEvent.stopPropagation();
        window.removeEventListener('click', swallowTouchClick, true);
      };
      window.addEventListener('click', swallowTouchClick, true);
      window.setTimeout(() => window.removeEventListener('click', swallowTouchClick, true), 450);
    }
    onCollapse(event.pointerType);
  }} />;
}

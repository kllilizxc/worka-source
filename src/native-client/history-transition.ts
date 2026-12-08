import type { HistoryPose } from './history-reveal';

/** Carry only the scrollport's physical pose across a semantic binding. The
 * native slot exposes the selected session, so there is no second history tree
 * and no decorative departure that input, drafts or references must wait for. */
export class NativeHistoryTransition {
  private held?: HistoryPose;
  constructor(_doc: Document | undefined, private freeze?: () => HistoryPose | undefined) {}
  capture(sessionId: string | undefined, destination: string): void {
    if (sessionId && sessionId !== destination) this.held = this.freeze?.();
  }
  release = (): HistoryPose | undefined => {
    const held = this.held; this.held = undefined;
    if (held) held.node.style.transform = '';
    return held;
  };
  cancel = () => { this.release(); };
  dispose() { this.cancel(); }
}

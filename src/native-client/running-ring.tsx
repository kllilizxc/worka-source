import runningRingStyles from '../shared/running-ring.css' with { type: 'text' };

export { runningRingStyles };

/** The same breathing outline as desktop chat icons, outside the tag's layout. */
export function RunningRing({ color }: { color?: string }) {
  // Keep cross-document arrival clones out of layout before their styles load.
  return <span data-worka-running-ring="" aria-hidden="true" style={{ position: 'absolute', color }} />;
}

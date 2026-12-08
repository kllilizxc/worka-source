/** Synchronous paint notification between the host and its same-origin native document. */
export const MASCOT_COMPOSER_PAINT = 'worka-mascot-composer-paint';

/** The visible composer in native-document coordinates, sampled on the face's clock. */
export type MascotComposerAnchor = { left: number; top: number; width: number };

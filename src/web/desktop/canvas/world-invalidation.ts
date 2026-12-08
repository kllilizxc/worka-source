import type { PresenterTheme, SceneBubble, SceneGroup, SceneNote, SceneRelation, Viewport } from './protocol';
import type { Rect } from './scene';

/** Compare the actual reconciled world, including local gesture changes, not
 * just successive incoming messages. A repeated authoritative scene may still
 * restore a position changed locally in the worker. */
export function worldSceneKey(notes: Iterable<SceneNote>, groups: Iterable<SceneGroup>, bubbles: Iterable<SceneBubble>,
  relations: readonly SceneRelation[], drawMode: boolean, draft?: Rect) {
  return JSON.stringify([[...notes], [...groups], [...bubbles], relations, drawMode, draft]);
}

export function sameViewport(a: Viewport, b: Viewport) {
  return a.width === b.width && a.height === b.height && a.dpr === b.dpr;
}

/** Theme values are plain data read in a stable order by the host. */
export function sameTheme(a: PresenterTheme | undefined, b: PresenterTheme) {
  return a !== undefined && JSON.stringify(a) === JSON.stringify(b);
}

import { ui } from './ui-copy';
import type { NoteId } from "./api";

/**
 * Dragging from a note's link handle to another note. The canvas only proposes
 * the link: a release on another card opens a conversation about it, and the
 * agent decides what the link should do. A release anywhere else cancels.
 */
export type LinkDragState =
  | { phase: "idle" }
  | { phase: "dragging"; fromId: NoteId; pointerId: number; targetId: NoteId | null };

export type LinkDragEvent =
  | { type: "start"; fromId: NoteId; pointerId: number }
  | { type: "move"; pointerId: number; overNoteId: NoteId | null }
  | { type: "release"; pointerId: number; overNoteId: NoteId | null }
  | { type: "cancel" };

export type LinkDragOutcome = { kind: "link"; fromId: NoteId; toId: NoteId } | { kind: "cancel" };

export const LINK_DRAG_IDLE: LinkDragState = { phase: "idle" };

/** A note cannot be linked to itself from the canvas; the pointer over its own card counts as blank canvas. */
function target(fromId: NoteId, overNoteId: NoteId | null) {
  return overNoteId && overNoteId !== fromId ? overNoteId : null;
}

export function linkDragStep(state: LinkDragState, event: LinkDragEvent): { state: LinkDragState; outcome?: LinkDragOutcome } {
  if (event.type === "start") return { state: { phase: "dragging", fromId: event.fromId, pointerId: event.pointerId, targetId: null } };
  if (state.phase !== "dragging") return { state };
  if (event.type === "cancel") return { state: LINK_DRAG_IDLE, outcome: { kind: "cancel" } };
  if (event.pointerId !== state.pointerId) return { state };
  const targetId = target(state.fromId, event.overNoteId);
  if (event.type === "move") return { state: targetId === state.targetId ? state : { ...state, targetId } };
  return { state: LINK_DRAG_IDLE, outcome: targetId ? { kind: "link", fromId: state.fromId, toId: targetId } : { kind: "cancel" } };
}

/** The two note IDs are already in context; ask the user only what they want to happen. */
export function linkPrefill() {
  return ui("让这两张便笺配合起来，帮我：");
}

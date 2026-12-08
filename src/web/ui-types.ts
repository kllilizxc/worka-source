import { type NoteId, type SessionId } from "./api";
import type { RuntimeOwner } from '@dsh-workbench/runtime/internal';

export type ArchiveTarget = RuntimeOwner & { title: string };

export type PanelKind = "recent" | "library" | "schedules" | "activity" | null;

/** A management page of the note detail that can be opened directly. */
export type DetailSection = "overview" | "skills" | "runs" | "setup" | "state";

export type Anchor = { x: number; y: number };

export type RuntimeSessionOpener = (sessionId: SessionId) => Promise<void> | void;

export type ConversationTarget = {
  /** Stable across retries of the same creation intent; distinct from a send request. */
  creationRequestId?: string;
  desktopId?: string;
  canvasPosition?: Anchor;
  noteId?: NoteId;
  sessionId?: SessionId;
  /** The user started this conversation on purpose (double-click, New): its bubble is there before the first message. */
  showBubble?: boolean;
  /** Open a fresh conversation panel instead of resuming the note session. */
  newSession?: boolean;
  /** Set when the panel is showing a native child session. */
  parentSessionId?: SessionId;
  childId?: SessionId;
  childMode?: "continuable" | "one-shot";
  /** Text placed in the input box, never sent automatically. */
  prefill?: string;
  /** What the conversation opens about; sent with session.prepare and injected into the agent's context. */
  context?: { linkFrom?: NoteId; linkTo?: NoteId; connectionId?: string; runId?: string; failureFingerprint?: string };
  anchor: Anchor;
  /** The anchor is where this conversation's identity really comes from (a button, a bubble, a card): its tag flies from there. Otherwise it simply appears. */
  flight?: boolean;
  /** The outgoing worker returns to its own bubble when this target is Home. */
  returnAnchor?: Anchor;
};

export type Camera = { x: number; y: number; scale: number };

export type PendingMap = Record<string, boolean>;

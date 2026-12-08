import type { NoteIcon } from '@dsh-workbench/runtime/internal';
type CreatedNoteSource = { id: string; title: string; desktopId?: string; paletteId?: string; color?: string; icon?: NoteIcon; source?: { sessionId?: string; toolCallId?: string } };
type HandoffSessionSource = { id: string; title?: string; desktopId?: string; paletteId?: string; noteId?: string; skillConnectionId?: string; conversationId?: string; continuedFromSessionId?: string };
type HandoffConnectionSource = { id: string; name: string; nodeIds: readonly string[] };
import type { CreatedNoteEntry, HomeHandoffNote, HomeHandoffTag } from '../created-note-contract';
import type { ConnectionLinkIdentity, NoteLinkIdentity, SessionLinkIdentity } from '../note-link-catalog';
import { resolveNotePalette } from '@dsh-workbench/runtime/internal';
import type { Theme } from '@dsh-workbench/runtime/internal';
import { NOTE_PALETTES } from '@dsh-workbench/runtime/internal';
import { conversationIdentity } from './conversation-identity';

export function readNotePaletteTheme(style: Pick<CSSStyleDeclaration, 'getPropertyValue'>): Theme {
  const tokens: Record<string, string> = {};
  for (const key of ['primary', 'accent', 'primary-foreground', ...NOTE_PALETTES.flatMap(id => [`palette-${id}-primary`, `palette-${id}-accent`])]) {
    const value = style.getPropertyValue(`--${key}`).trim();
    if (value) tokens[key] = value;
  }
  return { tokens } as Theme;
}

function projectNoteTag(note: CreatedNoteSource, theme: Theme): HomeHandoffNote {
  const palette = resolveNotePalette(theme, note);
  return {
    id: note.id, title: note.title, ...(note.icon ? { icon: note.icon } : {}),
    accent: palette.accent || 'currentColor', pale: palette.pale || 'transparent',
  };
}

function projectConnectionTag(connection: HandoffConnectionSource, notes: ReadonlyMap<string, CreatedNoteSource>, theme: Theme): ConnectionLinkIdentity {
  const endpoints = connection.nodeIds.map(id => notes.get(id));
  const firstKnown = endpoints.find(note => note !== undefined);
  const palette = firstKnown ? resolveNotePalette(theme, firstKnown) : undefined;
  const from = endpoints[0], to = endpoints.at(-1);
  const fromAccent = from && resolveNotePalette(theme, from).accent;
  const toAccent = to && resolveNotePalette(theme, to).accent;
  return {
    kind: 'connection', id: connection.id, title: connection.name,
    accent: palette?.accent || theme.tokens.primary || 'currentColor',
    pale: palette?.pale || theme.tokens.accent || 'transparent',
    ...(endpoints.length >= 2 && fromAccent && toAccent ? { gradient: [fromAccent, toAccent] as const } : {}),
  };
}

export function createdNoteEntries(notes: readonly CreatedNoteSource[], desktopId: string, sessionId: string, style: Pick<CSSStyleDeclaration, 'getPropertyValue'>): CreatedNoteEntry[] {
  const matched = notes.filter(note => note.desktopId === desktopId && note.source?.sessionId === sessionId && note.source.toolCallId);
  if (!matched.length) return [];
  const theme = readNotePaletteTheme(style);
  return matched.map(note => ({ ...projectNoteTag(note, theme), callId: note.source!.toolCallId! }));
}

/** Build the desktop's lookup tables once for a batch of native link identities. */
export function homeHandoffTagResolver(
  notes: readonly CreatedNoteSource[], sessions: readonly HandoffSessionSource[], desktopId: string,
  theme: Theme, connections: readonly HandoffConnectionSource[] = [],
): (session: HandoffSessionSource) => HomeHandoffTag | undefined {
  const desktopNotes = notes.filter(note => !note.desktopId || note.desktopId === desktopId);
  const byId = new Map(desktopNotes.map(note => [note.id, note]));
  const sessionById = new Map(sessions.map(session => [session.id, session]));
  const noteTags = new Map(desktopNotes.map(note => [note.id, projectNoteTag(note, theme)]));
  const connectionTags = new Map(connections.map(connection => [connection.id, projectConnectionTag(connection, byId, theme)]));
  const byCreator = new Map<string, { index: number; note: CreatedNoteSource }>();
  desktopNotes.forEach((note, index) => {
    if (note.source?.sessionId && !byCreator.has(note.source.sessionId)) byCreator.set(note.source.sessionId, { index, note });
  });
  return session => {
    const continued = session.continuedFromSessionId ? sessionById.get(session.continuedFromSessionId) : undefined;
    const conversation = session.conversationId ? sessionById.get(session.conversationId) : undefined;
    const connectionId = session.skillConnectionId ?? continued?.skillConnectionId ?? conversation?.skillConnectionId;
    const connection = connectionId ? connectionTags.get(connectionId) : undefined;
    if (connection) return connection;
    const directId = session.noteId ?? continued?.noteId ?? conversation?.noteId;
    const direct = directId ? noteTags.get(directId) : undefined;
    if (direct || connectionId) return direct;
    let created: { index: number; note: CreatedNoteSource } | undefined;
    for (const id of [session.id, session.continuedFromSessionId, session.conversationId]) {
      const candidate = id ? byCreator.get(id) : undefined;
      if (candidate && (!created || candidate.index < created.index)) created = candidate;
    }
    return created ? noteTags.get(created.note.id) : undefined;
  };
}

/** Markdown links and handoffs project the same current host identities and colors. */
export function markdownLinkCatalog(
  notes: readonly CreatedNoteSource[],
  sessions: readonly HandoffSessionSource[],
  desktopId: string,
  theme: Theme,
  connections: readonly HandoffConnectionSource[] = [],
): { notes: NoteLinkIdentity[]; connections: ConnectionLinkIdentity[]; sessions: SessionLinkIdentity[] } {
  const desktopNotes = new Map(notes.filter(note => !note.desktopId || note.desktopId === desktopId).map(note => [note.id, note]));
  const desktopSessions = sessions.filter(session => !session.desktopId || session.desktopId === desktopId);
  const handoffTag = homeHandoffTagResolver(notes, desktopSessions, desktopId, theme, connections);
  return {
    notes: notes.map(note => projectNoteTag(note, theme)),
    connections: connections.map(connection => projectConnectionTag(connection, desktopNotes, theme)),
    sessions: desktopSessions.map(session => {
      const identity = conversationIdentity(session.conversationId ?? session.id, session.paletteId);
      const palette = resolveNotePalette(theme, { id: session.id, paletteId: identity.palette });
      const note = handoffTag(session);
      return {
        id: session.id, title: session.title || '',
        accent: palette.accent || 'currentColor', pale: palette.pale || 'transparent',
        ...(session.conversationId ? { conversationId: session.conversationId } : {}),
        ...(session.continuedFromSessionId ? { continuedFromSessionId: session.continuedFromSessionId } : {}),
        ...(note ? { note } : {}),
      };
    }),
  };
}

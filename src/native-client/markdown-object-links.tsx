import { Children, createElement, isValidElement, type ReactNode } from 'react';
import { useSyncExternalStoreWithSelector } from 'use-sync-external-store/with-selector';
import { internalWorkbenchLink } from '../workbench-page-link';
import type { ConnectionLinkIdentity, NoteLinkIdentity, SessionLinkIdentity } from '../note-link-catalog';
import { ObjectTag, objectTagStyles } from './object-tag';
import { retainRecordListIdentity } from '../web/snapshot-identity';

type LinkCatalog = { notes: readonly NoteLinkIdentity[]; connections: readonly ConnectionLinkIdentity[]; sessions: readonly SessionLinkIdentity[] };
const empty: LinkCatalog = { notes: [], connections: [], sessions: [] };
export class MarkdownNoteCatalog {
  private current: LinkCatalog = empty;
  private notes = new Map<string, NoteLinkIdentity>();
  private connections = new Map<string, ConnectionLinkIdentity>();
  private sessions = new Map<string, SessionLinkIdentity>();
  private listeners = new Set<() => void>();
  subscribe = (fn: () => void) => { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; };
  snapshot = () => this.current;
  note = (id: string | undefined) => id ? this.notes.get(id) : undefined;
  connection = (id: string | undefined) => id ? this.connections.get(id) : undefined;
  session = (id: string | undefined) => id ? this.sessions.get(id) : undefined;
  update(notes: readonly NoteLinkIdentity[], connections: readonly ConnectionLinkIdentity[] = [], sessions: readonly SessionLinkIdentity[] = []) {
    notes = retainRecordListIdentity(this.current.notes, notes);
    connections = retainRecordListIdentity(this.current.connections, connections);
    sessions = retainRecordListIdentity(this.current.sessions, sessions);
    if (notes === this.current.notes && connections === this.current.connections && sessions === this.current.sessions) return;
    if (notes !== this.current.notes) this.notes = new Map(notes.map(note => [note.id, note]));
    if (connections !== this.current.connections) this.connections = new Map(connections.map(connection => [connection.id, connection]));
    if (sessions !== this.current.sessions) {
      this.sessions = new Map(sessions.map(session => [session.id, session]));
      for (const session of sessions) for (const id of [session.conversationId, session.continuedFromSessionId])
        if (id && !this.sessions.has(id)) this.sessions.set(id, session);
    }
    this.current = { notes, connections, sessions };
    for (const fn of this.listeners) fn();
  }
}

function textOf(children: ReactNode): string {
  return Children.toArray(children).map(child => typeof child === 'string' || typeof child === 'number' ? String(child)
    : isValidElement<{ children?: ReactNode }>(child) ? textOf(child.props.children) : '').join('');
}

function ObjectLink({ href, children, noteId, connectionId, sessionId, catalog }: {
  href: string; children: ReactNode; noteId?: string; connectionId?: string; sessionId?: string; catalog: MarkdownNoteCatalog;
}) {
  const { note, connection, session } = useSyncExternalStoreWithSelector(catalog.subscribe, catalog.snapshot, catalog.snapshot,
    () => ({ note: catalog.note(noteId), connection: catalog.connection(connectionId), session: catalog.session(sessionId) }),
    (previous, next) => previous.note === next.note && previous.connection === next.connection && previous.session === next.session);
  const kind = sessionId ? 'session' : connectionId ? 'connection' : 'note';
  const identity = sessionId ? session?.note ?? (!session ? connection ?? note : undefined) : connection ?? note;
  const label = sessionId ? session?.title.trim() || children : identity?.title || children;
  const palette = sessionId ? session ? session.note ?? session : connection ?? note : connection ?? note;
  const normalize = (value: string) => value.replace(/\s+/g, ' ').trim();
  const detail = sessionId ? label : children;
  const detailText = normalize(textOf(detail));
  const reference = identity?.title.trim() && detailText && detailText !== normalize(identity.title) ? identity : undefined;
  // Keep this component and its anchor stable when identity arrives or clears.
  return <><style>{objectTagStyles}</style><ObjectTag kind={kind} id={sessionId ?? connectionId ?? noteId}
    href={href} title={reference ? `${reference.title} · ${textOf(detail)}` : textOf(label)}
    icon={note?.icon} palette={palette} reference={reference}>{reference ? detail : label}</ObjectTag></>;
}

/** Return undefined to leave foreign and non-object links to the stock renderer. */
export function objectMarkdownLink(catalog: MarkdownNoteCatalog, documentHref: string, href: string, children: ReactNode, glyph: boolean) {
  // Image-only anchors retain their authored image and native behavior.
  if (!glyph) return undefined;
  const route = internalWorkbenchLink(href, documentHref);
  if (!route) return undefined;
  const connection = /^\/connections\/([^/]+)\/?$/.exec(route.pathname);
  const connectionId = connection ? decodeURIComponent(connection[1]!) : undefined;
  if (!route.noteId && !route.sessionId && !connectionId) return undefined;
  return createElement(ObjectLink, { href, children, noteId: route.noteId, connectionId, sessionId: route.sessionId, catalog });
}

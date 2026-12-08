import { useNativeCopy } from './messages';
import { useSyncExternalStore, type CSSProperties } from 'react';
import type { Context } from '@deepseek-ai/cordis';
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots';
import type {} from '@deepseek-ai/dsh-client-ui-tool/client';
import { GitBranch } from 'lucide-react';
import { NoteIcon } from '../../sdk/react/src/note-icon';
import type { CreatedNoteEntry, HomeHandoffSession } from '../created-note-contract';
import { workbenchPageUrl } from '../workbench-page-link';
import { ObjectTag, objectTagStyles } from './object-tag';
import { conversationAccent, conversationIdentity } from '../web/conversation-identity';
import { ConversationBubbleSurface, conversationBubbleStyles } from '../shared/ConversationBubbleSurface';
import homeSessionLinkStyles from './home-session-link.css' with { type: 'text' };
import { RunningRing, runningRingStyles } from './running-ring';
import { retainRecordListIdentity } from '../web/snapshot-identity';
const empty: readonly CreatedNoteEntry[] = [];
const emptySessions: readonly HomeHandoffSession[] = [];
/** Session-bound host facts, never inferred from model text or a tool's result body. */
export class CreatedNotes {
  private sessionId = '';
  private notes: readonly CreatedNoteEntry[] = empty;
  private sessions: readonly HomeHandoffSession[] = emptySessions;
  private homeBySession = new Map<string, boolean>();
  private activeSince = new Map<string, number>();
  private listeners = new Set<() => void>();
  private homeListeners = new Set<() => void>();
  private sessionTargets = new Map<string, HomeHandoffSession>();
  constructor(readonly open: (sessionId: string, note: CreatedNoteEntry) => void,
    readonly documentHref: () => string | undefined = () => typeof window === 'undefined' ? undefined : window.parent.location.href) {}
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  /** Transcript presentation depends on Home identity, not worker titles or activity. */
  subscribeHome = (listener: () => void) => { this.homeListeners.add(listener); return () => { this.homeListeners.delete(listener); }; };
  snapshot = (sessionId: string) => this.sessionId === sessionId ? this.notes : empty;
  sessionSnapshot = (sessionId: string) => this.sessionId === sessionId ? this.sessions : emptySessions;
  sessionTargetSnapshot = (sessionId: string, targetId: string | undefined) => this.sessionId === sessionId && targetId ? this.sessionTargets.get(targetId) : undefined;
  isHome = (sessionId: string) => this.homeBySession.get(sessionId) === true;
  isSelectedHome() { return this.isHome(this.sessionId); }
  /** Until host identity arrives, keep a possible Home intermediate step withheld. */
  mayBeHome = (sessionId: string) => this.homeBySession.get(sessionId) ?? (this.sessionId === sessionId);
  private recordHome(sessionId: string, home: boolean) {
    const changed = this.homeBySession.get(sessionId) !== home;
    this.homeBySession.delete(sessionId);
    this.homeBySession.set(sessionId, home);
    if (this.homeBySession.size > 12) {
      // Late updates for other sessions cannot evict the selected identity.
      const sessions = this.homeBySession.keys();
      const oldest = sessions.next().value!;
      this.homeBySession.delete(oldest === this.sessionId ? sessions.next().value! : oldest);
    }
    return changed;
  }
  select(sessionId: string, home?: boolean) {
    const sameSession = Boolean(sessionId && this.sessionId === sessionId);
    this.sessionId = sessionId;
    if (!sessionId) { this.homeBySession.clear(); this.activeSince.clear(); }
    else if (home !== undefined) this.recordHome(sessionId, home);
    if (!sameSession) {
      this.notes = empty;
      this.sessions = emptySessions;
      this.sessionTargets.clear();
    }
    this.emitHome(); this.emit();
  }
  setHome(sessionId: string, home: boolean) {
    if (sessionId && this.recordHome(sessionId, home)) { this.emitHome(); this.emit(); }
  }
  update(sessionId: string, notes: readonly CreatedNoteEntry[]) {
    if (sessionId !== this.sessionId) return;
    const next = retainRecordListIdentity(this.notes, notes);
    if (next === this.notes) return;
    this.notes = next; this.emit();
  }
  updateSessions(sessionId: string, sessions: readonly HomeHandoffSession[], home = false) {
    if (!sessionId || sessionId !== this.sessionId) return;
    const homeChanged = this.recordHome(sessionId, home);
    const liveIds = new Set<string>();
    const stabilized = sessions.map(item => {
      const live = item.status === 'running' || item.status === 'queued' || item.status === 'needs-you';
      if (!live) return item;
      liveIds.add(item.id);
      const since = this.activeSince.get(item.id) ?? item.updatedAt;
      if (since !== undefined && !this.activeSince.has(item.id)) this.activeSince.set(item.id, since);
      return since !== undefined && since !== item.updatedAt ? { ...item, updatedAt: since } : item;
    });
    for (const id of this.activeSince.keys()) if (!liveIds.has(id)) this.activeSince.delete(id);
    const next = retainRecordListIdentity(this.sessions, stabilized);
    const sessionsChanged = next !== this.sessions;
    if (sessionsChanged) {
      this.sessions = next;
      this.sessionTargets.clear();
      for (const item of next) for (const id of [item.id, item.conversationId, item.continuedFromSessionId])
        if (id && !this.sessionTargets.has(id)) this.sessionTargets.set(id, item);
    }
    if (homeChanged) this.emitHome();
    if (homeChanged || sessionsChanged) this.emit();
  }
  private emit() { for (const listener of this.listeners) listener(); }
  private emitHome() { for (const listener of this.homeListeners) listener(); }
  activate(sessionId: string, id: string, callId: string) {
    const note = this.snapshot(sessionId).find(note => note.id === id && note.callId === callId);
    if (note) this.open(sessionId, note);
  }
}

/** Shared navigation for the Home activity dock and ordinary worker replies. */
export function HomeSessionLink({ state, sessionId, targetSessionId, activity, relayDelay }: {
  state: CreatedNotes; sessionId: string; targetSessionId?: string; activity?: boolean; relayDelay?: number;
}) {
  const m = useNativeCopy();
  const home = useSyncExternalStore(state.subscribeHome, () => state.isHome(sessionId), () => state.isHome(sessionId));
  const target = useSyncExternalStore(state.subscribe, () => state.sessionTargetSnapshot(sessionId, targetSessionId), () => state.sessionTargetSnapshot(sessionId, targetSessionId));
  const targetId = target?.id;
  const documentHref = state.documentHref();
  const href = targetId && documentHref && workbenchPageUrl(`/~/session/${encodeURIComponent(targetId)}`, documentHref);
  if (!target || !href) return null;
  // Keep ordinary-session links live. Home history must not impersonate the dock.
  const live = activity ?? !home;
  const homeActivity = home && live;
  const status = live ? target.status : 'idle';
  const labels = {
    queued: m.handoffQueued,
    running: m.handoffRunning,
    idle: undefined,
    'needs-you': m.handoffNeedsYou,
    failed: m.handoffFailed,
    unknown: m.stateUnavailable,
  };
  const label = labels[status];
  const needsAction = status === 'needs-you' || status === 'failed';
  const note = target.note;
  const normalize = (value: string) => value.replace(/\s+/g, ' ').trim();
  const noteTitle = note && normalize(note.title) ? note.title : undefined;
  const taskTitle = normalize(target.title) ? target.title : undefined;
  const sameTitle = Boolean(noteTitle && taskTitle && normalize(taskTitle) === normalize(noteTitle));
  const detailTitle = noteTitle ? (!sameTitle ? taskTitle : undefined) : taskTitle;
  const fullTitle = noteTitle && detailTitle ? `${noteTitle} · ${detailTitle}` : noteTitle ?? detailTitle ?? target.title;
  if (homeActivity) {
    const identity = conversationIdentity(target.conversationId ?? target.id, target.paletteId);
    return <><style>{conversationBubbleStyles}{runningRingStyles}</style>
      <div data-worka-home-link="" data-worka-home-activity="" data-status={status}
        data-worka-thought-relay={relayDelay !== undefined && status === 'running' ? '' : undefined}
        style={relayDelay !== undefined ? { '--worka-thought-delay': `${relayDelay}ms` } as CSSProperties : undefined}>
        <ConversationBubbleSurface sessionId={target.id} title={fullTitle} peekTitle={noteTitle ?? ''}
          label={label ? `${fullTitle} · ${label}` : fullTitle}
          state={status === 'needs-you' ? 'needs-input' : status} href={href}
          accent={note?.accent ?? conversationAccent(identity.palette)} glyph={identity.glyph}
          gradient={note?.gradient} paper="var(--worka-home-link-paper, var(--background))"
          icon={note ? note.kind === 'connection' ? <GitBranch size={20} /> : <NoteIcon icon={note.icon} size={20} /> : undefined} />
      </div>
    </>;
  }
  return <><style>{objectTagStyles}{homeSessionLinkStyles}{runningRingStyles}</style><a data-worka-home-link="" data-status={live ? status : undefined} href={href} title={label ? `${fullTitle} · ${label}` : fullTitle}
    aria-label={label ? `${fullTitle} · ${label}` : fullTitle}
    style={{ '--handoff-note-accent': note?.accent,
      '--handoff-gradient-from': note?.gradient?.[0], '--handoff-gradient-to': note?.gradient?.[1] } as CSSProperties}>
    {status !== 'running' && status !== 'idle' && <span data-worka-home-link-indicator="" aria-hidden="true">
      {status === 'queued' ? <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round"><circle cx="8" cy="8" r="6" /><path d="M8 4.5V8l2.5 1.5" /></svg>
        : status === 'needs-you' ? '?' : status === 'failed' ? '!' : null}
    </span>}
    {note && <ObjectTag home kind={note.kind ?? 'note'} id={note.id} icon={note.icon} palette={note} title={note.title}>{note.title}</ObjectTag>}
    {!sameTitle && <span data-worka-home-link-title="">{target.title}</span>}
    {status === 'idle' && <span data-worka-home-link-indicator="" aria-hidden="true">
      <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><path d="M4 12 12 4M5 4h7v7" /></svg>
    </span>}
    {label && status !== 'running' && <span data-worka-home-link-status="">· {label}</span>}
    {needsAction && <svg data-worka-home-link-arrow="" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M6 3.5 10.5 8 6 12.5" /></svg>}
    {status === 'running' && <RunningRing color={note?.accent} />}
  </a></>;
}
export function CreatedNoteAccessories({ state, sessionId, callId, toolName, phase }: {
  state: CreatedNotes; sessionId: string; callId: string; toolName: string; phase: string;
}) {
  const m = useNativeCopy();
  const notes = useSyncExternalStore(state.subscribe, () => state.snapshot(sessionId));
  const home = useSyncExternalStore(state.subscribeHome, () => state.isHome(sessionId), () => state.isHome(sessionId));
  if (home || toolName !== 'workbench' || phase !== 'result') return null;
  return <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
    {notes.filter(note => note.callId === callId).map(note => <button key={note.id} type="button"
      data-created-note-id={note.id} aria-label={m.openNote + note.title}
      onClick={event => { event.stopPropagation(); state.activate(sessionId, note.id, callId); }}
      style={{ display: 'inline-flex', alignItems: 'center', gap: 6, maxWidth: '100%', border: 0, borderRadius: 10,
        padding: '6px 10px', color: note.accent, background: note.pale, cursor: 'pointer', font: 'inherit' }}>
      <NoteIcon icon={note.icon} size={16} /><span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{note.title}</span>
    </button>)}
  </div>;
}
export function registerCreatedNotes(ctx: Context, state: CreatedNotes) {
  return ctx.slots.inject('tool.call.accessories', () => ctx.slots.register({ name: 'tool.call.accessories', id: 'worka-created-notes' },
    (props: PropsRuntime<'tool.call.accessories'>) => <CreatedNoteAccessories {...props} sessionId={props.sessionId} state={state} />));
}

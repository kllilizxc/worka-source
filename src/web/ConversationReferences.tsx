import { Button, Textarea } from "@realiz3r/worka-ui";
import { useHostLocale } from './locales';
import { ui } from './ui-copy';
import { useWorkbenchRpc } from './connection-context';
import type { ReferenceSource } from './reference-source';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ConversationReferenceOwner } from '../conversation-reference-contract';
import { REFERENCES_CHANGED } from './reference-delivery';
import { ReferenceScreenshot } from './ReferenceScreenshot';
import { NoteIcon } from '../../sdk/react/src/note-icon';
import { FileText, X } from 'lucide-react';
import type { NoteSummary } from './api';
import { noteIdentityStyle } from './note-palette';
import type { PendingReference, ReferenceChipView } from '../reference-send-contract';
import { equal } from './snapshot-identity';
import { errorMessage } from './view-model';

const NO_NOTES: readonly NoteSummary[] = [];
type Reference = import('./api').RpcOutput<'conversation.reference.list'>[number];


/** This list never submits a native prompt; only the resident composer can send. */
export function ConversationReferences({ owner, notes = NO_NOTES, onOpenNote, onReferences, variant = 'inline', openId, onClose, removeRequest }: {
  owner: ConversationReferenceOwner;
  notes?: readonly NoteSummary[];
  onOpenNote?: (noteId: string, source?: ReferenceSource) => void;
  onReferences?: (owner: ConversationReferenceOwner, references: PendingReference[], chips: ReferenceChipView[]) => void;
  /** `composer`: the composer shows the chips; this renders only the card of the one that was opened. */
  variant?: 'inline' | 'composer';
  openId?: string;
  onClose?: () => void;
  /** A chip's remove button asks for the same guarded mutation as the card's own button. */
  removeRequest?: { referenceId: string; serial: number };
}) {
  useHostLocale();
  const rpc = useWorkbenchRpc();
  const load = (owner: ConversationReferenceOwner) => rpc('conversation.reference.list', owner);
  const [items, setItems] = useState<Reference[]>([]);
  const [loaded, setLoaded] = useState(false);
  const publishedRef = useRef<{ desktopId: string; sessionId: string; onReferences: typeof onReferences; references: PendingReference[]; chips: ReferenceChipView[] } | undefined>(undefined);
  useEffect(() => {
    if (!loaded || !onReferences) return;
    const chips = items.map((item): ReferenceChipView => {
      const noteId = item.context?.surfaces.find(surface => surface.kind === 'note' && surface.noteId)?.noteId;
      const note = noteId ? notes.find(note => note.id === noteId) : undefined;
      return { referenceId: item.referenceId, revision: item.revision, title: note?.title ?? item.source.label, ...(note?.icon ? { icon: note.icon } : {}),
        commented: item.body.trim().length > 0, locked: item.locked };
    });
    const references = items.map(item => ({ referenceId: item.referenceId, revision: item.revision, body: item.body, locked: item.locked,
      noteIds: [...new Set(item.context?.surfaces.flatMap(surface => surface.noteId ? [surface.noteId] : []) ?? [])] }));
    const previous = publishedRef.current;
    if (previous && previous.desktopId === owner.desktopId && previous.sessionId === owner.sessionId
      && previous.onReferences === onReferences && equal(previous.references, references) && equal(previous.chips, chips)) return;
    publishedRef.current = { desktopId: owner.desktopId, sessionId: owner.sessionId, onReferences, references, chips };
    onReferences(owner, references, chips);
  }, [loaded, items, notes, owner.desktopId, owner.sessionId, onReferences]);
  const [editing, setEditing] = useState<{ id: string; revision: number; body: string }>();
  const [error, setError] = useState('');
  const [pending, setPending] = useState<string>();
  const refresh = useCallback(async () => { setItems(await load(owner)); setLoaded(true); }, [owner.desktopId, owner.sessionId]);
  useEffect(() => {
    let alive = true, running = false, invalidated = false;
    const update = async () => {
      invalidated = true;
      if (running || document.hidden) return;
      running = true;
      while (alive && invalidated && !document.hidden) {
        invalidated = false;
        try { const items = await load(owner); if (alive && !invalidated) { setItems(items); setLoaded(true); } }
        catch (cause) { if (alive && !invalidated) setError(cause instanceof Error ? cause.message : ui("引用读取失败")); }
      }
      running = false;
    };
    void update();
    const changed = (event: Event) => {
      const detail = (event as CustomEvent<ConversationReferenceOwner>).detail;
      if (!detail || detail.desktopId === owner.desktopId && detail.sessionId === owner.sessionId) void update();
    };
    window.addEventListener(REFERENCES_CHANGED, changed);
    window.addEventListener('focus', update);
    return () => { alive = false; window.removeEventListener(REFERENCES_CHANGED, changed); window.removeEventListener('focus', update); };
  }, [owner.desktopId, owner.sessionId]);
  const mutate = async (id: string, action: () => Promise<unknown>) => {
    if (pending) return;
    setPending(id); setError('');
    try { await action(); setEditing(undefined); await refresh(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : ui("引用修改失败，请重试")); }
    finally { setPending(undefined); }
  };
  const lastRemove = useRef(0);
  useEffect(() => {
    if (!removeRequest || removeRequest.serial === lastRemove.current) return;
    lastRemove.current = removeRequest.serial;
    const item = items.find(item => item.referenceId === removeRequest.referenceId);
    if (item) void mutate(item.referenceId, () => rpc('conversation.reference.remove', { ...owner, referenceId: item.referenceId }));
  }, [removeRequest?.serial]);
  const composer = variant === 'composer';
  const shown = composer ? items.filter(item => item.referenceId === openId) : items;
  if (!shown.length && !error) return null;
  return <section className={composer ? 'conversation-references conversation-reference-card' : 'conversation-references'} aria-label={ui("待发送引用")} data-reference-session={owner.sessionId} data-reference-desktop={owner.desktopId}>
    {composer
      ? <div className="conversation-reference-title">{ui.rich("引用详情")}<span>{ui.rich("点击主发送按钮后才会执行")}</span><Button size="sm" variant="ghost" aria-label={ui("收起引用详情")} onClick={onClose}><X size={14} /></Button></div>
      : <div className="conversation-reference-title">{ui.rich("待发送引用 · {p0}", { p0: items.length })}<span>{ui.rich("点击主发送按钮后才会执行")}</span></div>}
    {error && <div role="alert">{error}<Button size="sm" variant="ghost" onClick={() => void refresh().then(() => setError(''), cause => setError(errorMessage(cause, ui("引用没有加载出来"))))}>{ui.rich("重试")}</Button></div>}
    <div className="conversation-reference-items">
      {shown.map(item => <article key={item.referenceId} data-reference-id={item.referenceId}>
        <small>{item.source.label}{item.screenshot ? ui(" · 含截图") : ''}{item.locked ? ui(" · 等待发送结果确认") : ''}</small>
        <div className="conversation-reference-sources">
          {[...new Set(item.context?.surfaces.flatMap(surface => surface.kind === 'note' && surface.noteId ? [surface.noteId] : []) ?? [])].map(id => {
            const note = notes.find(note => note.id === id);
            return <Button key={id} size="sm" variant="ghost" disabled={!onOpenNote}
              className="conversation-reference-source" onClick={() => onOpenNote?.(id, { referenceId: item.referenceId, surface: item.context!.surfaces.find(surface => surface.kind === 'note' && surface.noteId === id)! })}
              aria-label={note ? ui("查看来源便笺：{p0}", { p0: note.title }) : ui("查找来源便笺：{p0}", { p0: id })}>
              <span className="conversation-reference-source-icon" style={{ ...noteIdentityStyle(note ?? { id }), color: 'var(--note-accent)' }}>
                {note?.icon ? <NoteIcon icon={note.icon} size={16} /> : <FileText size={16} />}
              </span>
              <span>{note?.title ?? ui("查找来源便笺")}</span>
            </Button>;
          })}
        </div>
        {editing?.id === item.referenceId ? <Textarea aria-label={ui("编辑引用批注")} value={editing.body} onChange={event => setEditing({ ...editing, body: event.target.value })} /> : <p>{item.body}</p>}
        {item.screenshot && <ReferenceScreenshot owner={owner} referenceId={item.referenceId} screenshot={item.screenshot} />}
        <div>
          {editing?.id === item.referenceId
            ? <Button size="sm" variant="ghost" disabled={!!pending || !editing.body.trim()} onClick={() => void mutate(item.referenceId, () => rpc('conversation.reference.edit', { ...owner, referenceId: item.referenceId, revision: editing.revision, body: editing.body }))}>{ui.rich("保存")}</Button>
            : <Button size="sm" variant="ghost" disabled={!!pending} onClick={() => setEditing({ id: item.referenceId, revision: item.revision, body: item.body })}>{ui.rich("编辑")}</Button>}
          {editing?.id === item.referenceId && <Button size="sm" variant="ghost" onClick={() => setEditing(undefined)}>{ui.rich("取消")}</Button>}
          <Button size="sm" variant="ghost" disabled={!!pending} onClick={() => void mutate(item.referenceId, () => rpc('conversation.reference.remove', { ...owner, referenceId: item.referenceId }))}>{ui.rich("移除")}</Button>
        </div>
      </article>)}
    </div>
  </section>;
}

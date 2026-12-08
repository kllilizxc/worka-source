import { createElement, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import type { NoteReadNode, NoteRouteLocation } from '@dsh-workbench/runtime/internal';
import { useWorkbenchClient } from './connection-context';
import { useWorkbenchOnline } from './use-workbench-availability';
import { NoteNavigation } from './runtime-contexts';
import { annotationViewVersion } from './comment-delivery';
import { noteReadScope, readSavedNoteRead, subscribeSavedNoteRead, type SavedNoteRead } from './note-read-persistence';
import { ui } from './ui-copy';
import './styles/saved-content.css';

function renderNode(node: NoteReadNode, key: number): ReactNode {
  if (typeof node === 'string') return node;
  if (node.tag === 'img') return node.media
    ? <img key={key} src={node.media} alt={node.alt} loading="lazy" />
    : <span key={key} className="saved-note-media">{node.alt ? ui('图片或嵌入内容：{p0}（尚未离线保存）', { p0: node.alt }) : ui('图片或嵌入内容尚未离线保存')}</span>;
  return createElement(node.tag, { key }, ...node.children.map(renderNode));
}

/** Uses only the actual note's last rendered passive tree. Empty/missing data
 * falls back to its existing overview, never a fabricated business renderer. */
export function SavedNoteContent({ noteId, source, version, route, fallback, onActivate }: {
  noteId: string; source?: string; version?: string; route?: NoteRouteLocation; fallback: ReactNode; onActivate?: () => void;
}) {
  const client = useWorkbenchClient(), navigation = useContext(NoteNavigation);
  const online = useWorkbenchOnline();
  const subscribeRoute = useCallback((listener: () => void) => navigation?.routes?.subscribe(noteId, listener) ?? (() => {}), [navigation?.routes, noteId]);
  const readRoute = useCallback(() => navigation?.routes?.get(noteId), [navigation?.routes, noteId]);
  const currentRoute = useSyncExternalStore(subscribeRoute, readRoute, readRoute);
  const scope = noteReadScope(client, noteId, version ?? (source ? annotationViewVersion(source) : undefined), route ?? currentRoute);
  const stableScope = useMemo(() => scope, [scope?.address]);
  const [saved, setSaved] = useState<{ address: string; value: SavedNoteRead }>();
  useEffect(() => {
    if (!stableScope) return;
    let active = true;
    const restore = () => { void readSavedNoteRead(stableScope).then(value => { if (active && value) setSaved({ address: stableScope.address, value }); }); };
    restore();
    const release = subscribeSavedNoteRead(stableScope, restore);
    return () => { active = false; release(); };
  }, [stableScope]);
  const value = saved?.address === stableScope?.address ? saved?.value : undefined;
  const root = useRef<HTMLDivElement>(null);
  const available = Boolean(value);
  useEffect(() => {
    if (!value || !root.current) return;
    const node = root.current;
    let interacted = false;
    const restore = () => { if (!interacted) node.scrollTop = value.scroll * Math.max(0, node.scrollHeight - node.clientHeight); };
    const stopRestore = () => { interacted = true; };
    for (const event of ['pointerdown', 'touchstart', 'wheel', 'keydown']) node.addEventListener(event, stopRestore, { passive: true });
    node.addEventListener('load', restore, true);
    const resize = new ResizeObserver(restore);
    resize.observe(node.firstElementChild ?? node);
    if (node.querySelector('article')) resize.observe(node.querySelector('article')!);
    restore();
    const timer = setTimeout(() => { interacted = true; resize.disconnect(); }, 5000);
    return () => {
      clearTimeout(timer); resize.disconnect(); node.removeEventListener('load', restore, true);
      for (const event of ['pointerdown', 'touchstart', 'wheel', 'keydown']) node.removeEventListener(event, stopRestore);
    };
    // A new successful save updates text, never the user's reading position.
  }, [stableScope?.address, available]);
  if (!value) return fallback;
  return <div ref={root} className="saved-note-content" data-note-read-projection data-note-host-presentation="saved"
    role={onActivate ? 'button' : undefined} tabIndex={onActivate ? 0 : undefined}
    onClick={onActivate ? event => {
      if (event.target instanceof Element && event.target.closest('a, button, input, textarea, select')) return;
      event.stopPropagation();
      onActivate();
    } : undefined}
    onKeyDown={onActivate ? event => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      event.stopPropagation();
      onActivate();
    } : undefined}>
    {!online && <p className="saved-note-status" role="status">{ui('显示上次打开时保存的内容，连接恢复后会更新')}</p>}
    <article className="saved-note-reading">{value.projection.nodes.map(renderNode)}</article>
    {value.projection.truncated && !online && <p className="saved-note-status">{ui('这里只保存了部分已加载内容，连接后可继续查看')}</p>}
  </div>;
}

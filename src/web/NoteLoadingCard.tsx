import type { NoteIcon as Icon } from '@dsh-workbench/runtime/internal';
import { NoteIcon } from '../../sdk/react/src/note-icon';
import { useHostLocale } from './locales';
import { ui } from './ui-copy';

const activeSyncOwners = new Set<string>();
const syncListeners = new Set<() => void>();

export function setNoteSyncing(owner: string, active: boolean) {
  const changed = active ? (!activeSyncOwners.has(owner) && (activeSyncOwners.add(owner), true)) : activeSyncOwners.delete(owner);
  if (changed) for (const listener of [...syncListeners]) listener();
}

export function subscribeNoteSyncing(listener: () => void) {
  syncListeners.add(listener);
  return () => { syncListeners.delete(listener); };
}

export function hasActiveNoteSync() {
  return activeSyncOwners.size > 0;
}

export function SyncSpinner({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <circle cx="12" cy="12" r="8.5" stroke="currentColor" strokeOpacity="0.2" strokeWidth="2.1" />
      <path d="M12 3.5a8.5 8.5 0 0 1 8.21 6.3" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" />
    </svg>
  );
}

export function NoteSyncBadge({ still = false, delayed = false }: { still?: boolean; delayed?: boolean }) {
  useHostLocale();
  return (
    <span className="note-sync-badge" role="status" aria-busy="true" aria-label={ui('正在同步')} title={ui('正在同步')} data-still={still || undefined} data-delayed={delayed || undefined}>
      <SyncSpinner size={14} />
    </span>
  );
}

/** Quiet card placeholder when no cached snapshot is available yet: keeps only
 * the note's icon, title and top-right loading spinner, without placeholder copy. */
export function NoteLoadingCard({ name, icon, still = false }: { name: string; icon?: Icon; summary?: string; still?: boolean }) {
  useHostLocale();
  return <div className="note-loading-card" role="status" aria-busy="true" aria-label={ui('正在同步')} data-still={still || undefined}>
    <div className="note-loading-card-header">
      <div className="note-loading-card-title">{icon && <NoteIcon icon={icon} size={18} />}<strong title={name}>{name}</strong></div>
      <span className="note-sync-badge is-inline" aria-hidden="true" data-still={still || undefined}>
        <SyncSpinner size={14} />
      </span>
    </div>
  </div>;
}

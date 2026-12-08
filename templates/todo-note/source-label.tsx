import { NoteIcon } from '@realiz3r/worka-react';
import { Button } from '@/components/ui/button';
import type { TodoListItem } from './list';
import { ui } from './messages';

/** The page query supplies identities and current metadata; cards do no lookup. */
export function TodoSourceLabel({ item, iconsOnly = false, onOpenNote }: {
  item: Pick<TodoListItem, 'sources'>;
  iconsOnly?: boolean;
  onOpenNote?: (noteId: string) => void;
}) {
  const sources = [...new Map((item.sources ?? []).map(source => [source.noteId ?? source.key, source])).values()];
  if (!sources.length) return null;
  const names = sources.map(source => source.name || ui('来源')).join(' · ');
  return <span title={names} role={iconsOnly && !onOpenNote ? 'img' : undefined} aria-label={iconsOnly && !onOpenNote ? names : undefined} style={{ display: 'inline-flex', alignItems: 'center', gap: 8, minWidth: 0, maxWidth: '100%', overflow: 'hidden', verticalAlign: 'middle' }}>
    {sources.map(source => {
      const label = source.name || ui('来源');
      const content = <>
        <NoteIcon icon={source.icon} size={14} />
        {!iconsOnly && <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{label}</span>}
      </>;
      return onOpenNote && source.noteId
        ? <Button key={source.noteId ?? source.key} variant="link" size="sm" className="folio-source-link" aria-label={ui('查看来源：{p0}', { p0: label })} onClick={() => onOpenNote(source.noteId!)}>{content}</Button>
        : <span key={source.noteId ?? source.key} style={{ display: 'inline-flex', alignItems: 'center', gap: 4, minWidth: 0 }}>{content}</span>;
    })}
  </span>;
}

import { EmptyState, NoteHeader, NoteSurface, QueryState, useNote, useUi } from '@realiz3r/worka-react';
import { messages } from './messages';

export default function Compact() {
  const { useQuery, host, metadata } = useNote<typeof import('./actions')>();
  const query = useQuery('overview', {name: metadata.name}), text = useUi(messages);
  return <NoteSurface header={<NoteHeader name={metadata.name || text.noteName} />}>
    <QueryState query={query}>{overview => overview.total
      ? overview.kind === 'task'
        ? (() => {
            const progress = overview.total > 0 ? Math.max(0, Math.min(100, Math.round(overview.completed / overview.total * 100))) : 0;
            return <div className="flex h-full items-center justify-center"><figure className="relative mx-auto aspect-square w-full max-w-28" role="img" aria-label={`${text.progress}: ${progress}%`}><svg viewBox="0 0 100 100" className="size-full -rotate-90" aria-hidden="true"><circle cx="50" cy="50" r="42" fill="none" stroke="var(--muted)" strokeWidth="8"/><circle cx="50" cy="50" r="42" pathLength="100" fill="none" stroke="var(--primary)" strokeWidth="8" strokeLinecap="round" strokeDasharray={`${progress} 100`}/></svg><div className="absolute inset-0 flex items-center justify-center text-center"><strong className="text-2xl font-semibold tabular-nums">{`${overview.completed} / ${overview.total}`}</strong></div></figure></div>;
          })()
        : <div className="min-w-0 space-y-2"><figure className="min-w-0 space-y-1" aria-label={overview.kind === 'log' ? text.entries : text.summary}><figcaption className="text-sm text-muted-foreground">{overview.kind === 'log' ? text.entries : text.summary}</figcaption>{overview.kind === 'log' && <strong className="text-4xl font-semibold tracking-tight tabular-nums">{overview.total}</strong>}</figure>
            <p className="line-clamp-3 break-words text-sm text-foreground">{overview.kind === 'log' ? overview.latest : overview.summary}</p></div>
      : <EmptyState title={text.empty} description={overview.kind === 'task' ? text.emptyHint : text.emptyRecordHint} action={{label:text.open,onPress:()=>host.openNote(metadata.id)}} />}
    </QueryState>
  </NoteSurface>;
}

import { NoteHeader, NoteSurface, QueryState, useNote, useUi } from '@realiz3r/worka-react';
import { Button } from '@/components/ui/button';
import { weekLabel } from './calendar';
import { messages } from './messages';

export default function Compact() {
  const { useQuery, host, metadata } = useNote<typeof import('./actions')>();
  const query = useQuery('readWeek', {});
  const labels = useUi(messages);
  const { locale } = useUi();
  return <NoteSurface header={<NoteHeader name={metadata.name || labels.name} />}>
    <QueryState query={query}>{({ issue }) => (
      <Button variant="ghost" className="h-auto min-h-11 w-full flex-col items-start gap-1 whitespace-normal px-0 text-start"
        onClick={() => void host.openNote(metadata.id)}>
        {issue ? <>
          <time className="text-xs text-muted-foreground" dateTime={issue.published}>{weekLabel(issue.published, locale)}</time>
          <strong className="line-clamp-2 text-sm">{issue.headline}</strong>
        </> : labels.empty}
      </Button>
    )}
    </QueryState>
  </NoteSurface>;
}

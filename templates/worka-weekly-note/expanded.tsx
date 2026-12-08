import { useState } from 'react';
import { EmptyState, NoteHeader, NoteSurface, QueryState, useMutation, useNote, usePageState, useUi } from '@realiz3r/worka-react';
import { messages } from './messages';
import { WeekTimeline } from './timeline';

export default function Expanded() {
  const { useQuery, mutations, host, metadata } = useNote<typeof import('./actions')>();
  const page = usePageState('weeks');
  const query = useQuery('readWeek', page.recordId ? { published: page.recordId } : {});
  const load = useMutation(mutations.loadArchive);
  const labels = useUi(messages);
  const { locale } = useUi();
  const [sourceError, setSourceError] = useState('');
  const openSource = async (url: string) => {
    setSourceError('');
    try { await host.openExternal(url); }
    catch (error) { setSourceError(error instanceof Error ? error.message : String(error)); }
  };
  return <NoteSurface header={<NoteHeader name={metadata.name || labels.name} />}>
    <QueryState query={query}>{({ issue, previous, next }) => issue
      ? <WeekTimeline issue={issue} previous={previous} next={next} select={page.open} openSource={openSource} labels={labels} locale={locale} />
      : page.recordId
        ? <EmptyState title={labels.missing} action={{ label: labels.latest, onPress: () => page.open() }} />
        : <EmptyState title={labels.empty} action={{ label: labels.load, onPress: () => void load.mutate({}) }} />}
    </QueryState>
    {(sourceError || load.error) && <p role="alert">{sourceError || load.error?.message}</p>}
  </NoteSurface>;
}

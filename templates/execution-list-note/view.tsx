import { Input } from "@/components/ui/input";
import { TaskHistory } from './history';
import { defineNoteView, EmptyState, List, ListRow, NoteIcon, NoteSurface, QueryState, RelatedRecords, Section, StatusBadge, useLocation, useMutation, useNote, useUi } from '@realiz3r/worka-react';
import { Button } from '@/components/ui/button';
import { useEffect, useMemo, useState } from 'react';
import { messages } from './messages';
function TaskList() {
    const { metadata, mode, layout, host, actions, mutations, usePagedQuery, useQuery } = useNote<typeof import('./actions')>();
    const text = useUi(messages);
    const compact = mode === 'compact';
    const [search, setSearch] = useState('');
    const [archived, setArchived] = useState(false);
    const currentPage = usePagedQuery('tasksSearch', { search: compact ? '' : search }, { enabled: compact || !archived });
    const archivePage = usePagedQuery('archivedTasks', { search }, { enabled: !compact && archived });
    const page = !compact && archived ? archivePage : currentPage;
    const count = useQuery('activeTaskCount', {});
    const navigation = useMutation();
    const archiveTask = useMutation(mutations.archiveTask, { key: input => input.id });
    const restoreTask = useMutation(mutations.restoreTask, { key: input => input.id });
    const markRead = useMutation(mutations.markRead, { key: input => input.id });
    const { recordId, requestId } = useLocation();
    const locationQuery = useQuery('taskDetail', { id: recordId ?? '' }, { enabled: !!recordId && !compact });
    useEffect(() => {
        if (recordId && !compact)
            setSearch('');
    }, [recordId, requestId, compact]);
    const target = locationQuery.data;
    useEffect(() => {
        if (target && recordId && !compact) setArchived(Boolean(target.archived));
    }, [target?.id, target?.archived, recordId, compact]);
    const tasks = target && !search && Boolean(target.archived) === archived && !page.items.some(item => item.id === recordId) ? [target, ...page.items] : page.items;
    useEffect(() => {
        if (!recordId || !target || search || compact)
            return;
        const row = Array.from(document.querySelectorAll<HTMLElement>('[data-task-id]')).find(el => el.dataset.taskId === recordId);
        row?.scrollIntoView({ block: 'center' });
        row?.focus({ preventScroll: true });
    }, [recordId, requestId, target, search, compact]);
    const shared = metadata.access?.kind === 'shared';
    // Keep complete rows in the fixed compact viewport; the full list is one tap away.
    const compactRows = Math.max(1, Math.min(3, Math.floor(((layout.maxHeight || 210) - 124) / 52)));
    const visibleTasks = compact ? tasks.slice(0, compactRows) : tasks;
    const sessionKey = JSON.stringify([...new Set(visibleTasks.flatMap(task => task.sessionId ? [task.sessionId] : []))].sort());
    const sessionIds = useMemo(() => JSON.parse(sessionKey) as string[], [sessionKey]);
    const sessionActivity = useQuery('sessionActivity', { sessionIds }, {
        enabled: !shared && !compact && sessionIds.length > 0,
        prepare: () => actions.loadSessions({ sessionIds }),
    });
    const statuses = new Map((sessionActivity.data ?? []).map(item => [item.id,item.status]));
    const sessionLabel = (id:string) => sessionActivity.error ? text.sessionUnavailable
        : statuses.get(id) === 'running' ? text.sessionRunning : statuses.get(id) === 'needs-input' ? text.sessionNeedsInput
        : statuses.get(id) === 'idle' ? text.sessionIdle : statuses.get(id) === 'unavailable' ? text.sessionUnavailable : text.sessionLoading;
    const historyIds = visibleTasks.map(task => task.id);
    const historyPresence = useQuery('historyPresence', {ids:historyIds}, {enabled:!shared && !compact && historyIds.length > 0});
    const retained = new Set(historyPresence.data?.ids ?? []);
    const pagination = (page.hasPrevious || page.hasNext) && <nav aria-label={text.pagination} className="task-list-pagination">
    <Button size="sm" variant="ghost" disabled={!page.hasPrevious} onClick={page.previous}>{text.previous}</Button>
    <Button size="sm" variant="ghost" disabled={!page.hasNext || page.loading} onClick={page.next}>{text.next}</Button>
  </nav>;
    return <NoteSurface className="task-list-note" header={<Section className="task-list-heading" title={<span className="task-list-title"><span aria-hidden="true" className="text-muted-foreground"><NoteIcon icon={metadata.icon} size={16}/></span><span>{metadata.name || text.noteName}</span></span>} action={!search && !archived && count.data !== undefined ? <StatusBadge>{text.count(count.data)}</StatusBadge> : undefined}/>} footer={<>{pagination}{compact && tasks.length > 0 && <Button size="sm" variant="ghost" onClick={() => void navigation.run(() => host.openNote(metadata.id))}>{text.viewAll}</Button>}{(navigation.error || archiveTask.error || restoreTask.error || markRead.error) && <p role="alert">{(navigation.error || archiveTask.error || restoreTask.error || markRead.error)?.message}</p>}</>}>
    <style>{styles}</style>
    {!compact && <div><Input placeholder={text.search} value={search} aria-label={text.search} onChange={event => setSearch(event.target.value)} type="search"/><Button aria-label={text.clearSearch} type="button" variant="ghost" onClick={() => setSearch("")}>×</Button>{!shared && <Button type="button" variant="ghost" aria-pressed={archived} onClick={() => setArchived(value => !value)}>{archived ? text.currentTasks : text.archivedTasks}</Button>}</div>}
    {recordId && !compact && <QueryState query={locationQuery}>{target => target ? null : <p role="alert">{text.targetMissing}</p>}</QueryState>}
    {historyPresence.error && <p role="alert">{historyPresence.error.message}</p>}
    <QueryState query={page}>{() => visibleTasks.length ? <List>
      {visibleTasks.map(task => <li key={task.id} data-task-id={task.id} tabIndex={-1} aria-current={recordId === task.id ? 'true' : undefined}>
        <ListRow as="div" selected={recordId === task.id} title={compact && !shared && task.sessionId ? <Button variant="ghost" className="ui-row-title" aria-label={text.openTaskSession(task.title)} onClick={event => {
                        event.stopPropagation();
                        void navigation.run(() => host.openSession(task.sessionId!));
                    }}>{task.title}</Button> : task.title} description={task.progress?.summary || (!shared && !task.sessionId ? text.noSession : undefined)} trailing={<>{compact && <RelatedRecords recordId={task.id} compact/>}{!compact && !shared && task.sessionId && <Button size="sm" variant="ghost" onClick={() => void navigation.run(() => host.openSession(task.sessionId!))}>{text.openSession}</Button>}</>}/>
        {!compact && <><div>{!shared && task.sessionId && <StatusBadge tone={statuses.get(task.sessionId) === 'running' ? 'accent' : statuses.get(task.sessionId) === 'needs-input' ? 'warning' : 'neutral'}>{sessionLabel(task.sessionId)}</StatusBadge>}{task.progress && (task.readRevision ?? 0) < task.progress.revision && (shared ? <StatusBadge tone="accent">{text.unread}</StatusBadge> : <Button size="sm" variant="ghost" aria-label={text.markTaskRead(task.title)} disabled={markRead.statusFor(task.id) === 'pending'} onClick={() => void markRead.mutate({ id: task.id, revision: task.progress!.revision })}>{text.unread} · {text.markRead}</Button>)}{!shared && (archived ? <Button size="sm" variant="ghost" aria-label={text.restoreTask(task.title)} disabled={restoreTask.statusFor(task.id) === 'pending'} onClick={() => void restoreTask.mutate({ id: task.id })}>{text.restore}</Button> : <Button size="sm" variant="ghost" aria-label={text.archiveTask(task.title)} disabled={archiveTask.statusFor(task.id) === 'pending'} onClick={() => void archiveTask.mutate({ id: task.id })}>{text.archive}</Button>)}</div>{!shared && retained.has(task.id) && <TaskHistory id={task.id}/>}<RelatedRecords recordId={task.id}/></>}
      </li>)}
    </List> : <EmptyState title={search ? text.noMatches : archived ? text.noArchived : text.emptyTitle} description={page.hasNext ? text.emptyPage : search || archived ? undefined : text.empty}/>}</QueryState>
  </NoteSurface>;
}
const styles = `
.task-list-heading { width: 100%; }
.task-list-title { display: flex; align-items: center; gap: 8px; min-width: 0; }
.task-list-title > span:last-child { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.task-list-pagination { display: flex; align-items: center; gap: 8px; }
.task-list-note[data-mode="expanded"] .ui-row-title,
.task-list-note[data-mode="expanded"] .ui-row-description { white-space: pre-wrap; overflow-wrap: anywhere; }
.task-list-note .ui-surface-footer [role="alert"] { width: 100%; overflow-wrap: anywhere; }
.task-history-content, .task-history-diff { white-space: pre-wrap; overflow-wrap: anywhere; }
.task-history-diff { max-width: 100%; overflow-x: auto; }
`;
const branch = async () => ({ default: TaskList });
export default defineNoteView({ compact: branch, expanded: branch });

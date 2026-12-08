import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Checkbox } from '@/components/ui/checkbox';
import { Card, CardHeader, CardTitle, CardContent } from '@/components/ui/card';
import { EmptyState, List, ListRow, NoteHeader, NoteSurface, QueryState, useMutation, useNote, useUi } from '@realiz3r/worka-react';
import { messages } from './messages';

export default function Expanded() {
  const { mutations, useQuery, metadata } = useNote<typeof import('./actions')>();
  const query=useQuery('list'), overview=useQuery('overview', {name: metadata.name}), text=useUi(messages);
  const add=useMutation(mutations.add,{query}), toggle=useMutation(mutations.toggle,{query,key:({id})=>id});
  const archive=useMutation(mutations.archive,{query,key:({id})=>id}), restore=useMutation(mutations.restore,{query,key:({id})=>id});
  const [title,setTitle]=useState(''), [showArchived,setShowArchived]=useState(false);
  const error=add.error??toggle.error??archive.error??restore.error;
  return <NoteSurface header={<NoteHeader name={metadata.name || text.noteName} />}>
    <div className="mx-auto grid w-full max-w-2xl grid-cols-1 gap-4">
      <QueryState query={overview}>{summary=><QueryState query={query}>{items=><>
        <Card><CardContent>{summary.kind === 'task' ? <figure className="min-w-0 space-y-1" aria-label={text.count}><figcaption className="text-sm text-muted-foreground">{text.count}</figcaption><div className="flex flex-wrap items-baseline gap-x-2"><strong className="text-4xl font-semibold tracking-tight tabular-nums">{summary.completed}</strong><span className="text-sm text-muted-foreground">{`/ ${summary.total}`}</span></div></figure> : summary.kind === 'log' ? <><figure className="min-w-0 space-y-1" aria-label={text.entries}><figcaption className="text-sm text-muted-foreground">{text.entries}</figcaption><strong className="text-4xl font-semibold tracking-tight tabular-nums">{summary.total}</strong></figure>{summary.latest && <p className="mt-2 break-words text-sm">{text.latest}: {summary.latest}</p>}</> : <><h2 className="font-medium">{text.summary}</h2><p className="mt-2 break-words text-sm">{summary.summary}</p></>}</CardContent></Card>
        <Card><CardHeader><CardTitle>{text.list}</CardTitle></CardHeader><CardContent className="space-y-4">
          <form className="flex gap-2" onSubmit={async event=>{event.preventDefault();if(await add.mutate({title}))setTitle('');}}>
            <Input className="min-w-0" aria-label={text.title} placeholder={text.title} maxLength={600} value={title} disabled={add.status==='pending'} onChange={event=>setTitle(event.target.value)} />
            <Button type="submit" disabled={!title.trim()||add.status==='pending'}>{text.add}</Button>
          </form>
          {items.filter(item=>!item.archived).length ? <List>{items.filter(item=>!item.archived).map(item=><ListRow key={item.id} title={<span className="ui-row-title overflow-visible whitespace-normal break-words">{item.title}</span>}
            description={item.detail ? <span className="whitespace-pre-line break-words">{item.detail}</span> : undefined}
            leading={summary.kind === 'task' ? <Checkbox aria-label={item.title} checked={item.done} disabled={toggle.statusFor(item.id)==='pending'} onCheckedChange={()=>void toggle.mutate({id:item.id})} /> : undefined}
            trailing={<Button variant="ghost" size="sm" className="min-h-10" aria-label={`${text.archiveItem}: ${item.title}`} disabled={['pending','unknown'].includes(archive.statusFor(item.id))} onClick={()=>void archive.mutate({id:item.id})}>{text.archive}</Button>} />)}</List>
            : <EmptyState title={text.empty} description={summary.kind === 'task' ? text.emptyHint : text.emptyRecordHint} />}
          {items.some(item=>item.archived) && <div><Button variant="ghost" size="sm" className="min-h-10" aria-expanded={showArchived} onClick={()=>setShowArchived(!showArchived)}>{showArchived ? text.hideArchived : text.showArchived} ({items.filter(item=>item.archived).length})</Button>
            {showArchived && <List aria-label={text.archived}>{items.filter(item=>item.archived).map(item=><ListRow key={item.id} title={<span className="ui-row-title overflow-visible whitespace-normal break-words">{item.title}</span>}
              description={item.detail ? <span className="whitespace-pre-line break-words">{item.detail}</span> : undefined}
              trailing={<Button variant="ghost" size="sm" className="min-h-10" aria-label={`${text.restoreItem}: ${item.title}`} disabled={['pending','unknown'].includes(restore.statusFor(item.id))} onClick={()=>void restore.mutate({id:item.id})}>{text.restore}</Button>} />)}</List>}</div>}
        </CardContent></Card>
      </>}</QueryState>}</QueryState>
      {error&&<p role="alert" className="text-sm text-destructive">{error.message}</p>}
    </div>
  </NoteSurface>;
}

import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { EmptyState, NoteHeader, NoteSurface, QueryState, useNote, useUi } from '@realiz3r/worka-react';
import { messages } from './messages';
import { PackBubble, PackFace, usePack, type Manifest } from './pack-preview';

type Row = { id: string; manifest: Record<string, unknown>; source: string; updatedAt: string; installedAt?: string };

function PackCard({ row }: { row: Row }) {
  const text = useUi(messages), pack = usePack(row.source), manifest = row.manifest as Manifest;
  const bodies = manifest.bodies ?? [], eyes = manifest.eyes ?? [];
  const status = !row.installedAt ? text.notInstalled : row.installedAt < row.updatedAt ? text.changed : text.installed;
  return <Card>
    <CardHeader className="flex flex-row items-center justify-between gap-2">
      <CardTitle className="min-w-0 truncate">{manifest.name ?? row.id}</CardTitle>
      <div className="flex shrink-0 items-center gap-2 text-xs text-muted-foreground">
        <span>{text.version} {manifest.version}</span>
        <Badge variant={status === text.installed ? 'secondary' : 'outline'}>{status}</Badge>
      </div>
    </CardHeader>
    <CardContent className="space-y-4">
      {pack.error ? <p className="text-sm text-destructive">{text.loadFailed}: {pack.error}</p> : pack.module && <>
        {bodies.length > 0 && <section className="space-y-4"><h3 className="text-sm font-medium">{text.bodies} · {text.bubbles}</h3>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">{bodies.map(body => <figure key={body.id} className="flex min-w-0 flex-col items-center gap-1">
            <PackBubble module={pack.module!} manifest={manifest} bodyId={body.id} text={text.reply} failedText={text.bubbleFailed} />
            <PackFace module={pack.module!} manifest={manifest} bodyId={body.id} eyesId={eyes[0]?.id} scale={1.2} label={body.label ?? body.id} failedText={text.drawFailed} />
            <figcaption className="text-xs">{body.label ?? body.id}</figcaption></figure>)}</div></section>}
        {eyes.length > 0 && <section className="space-y-2"><h3 className="text-sm font-medium">{text.eyes}</h3>
          <div className="flex flex-wrap gap-3">{eyes.map(item => <figure key={item.id} className="flex flex-col items-center gap-1">
            <PackFace module={pack.module!} manifest={manifest} bodyId={bodies[0]?.id} eyesId={item.id} label={item.label ?? item.id} failedText={text.drawFailed} />
            <figcaption className="text-xs">{item.label ?? item.id}</figcaption></figure>)}</div></section>}
        <section className="space-y-2"><h3 className="text-sm font-medium">{text.expanded}</h3>
          <PackFace module={pack.module} manifest={manifest} bodyId={bodies[0]?.id} eyesId={eyes[0]?.id} width={260} scale={1.2} label={`${manifest.name ?? row.id} · ${text.expanded}`} failedText={text.drawFailed} /></section>
      </>}
    </CardContent>
  </Card>;
}

export default function Expanded() {
  const { useQuery, metadata } = useNote<typeof import('./actions')>();
  const query = useQuery('packs'), text = useUi(messages);
  return <NoteSurface header={<NoteHeader name={metadata.name || text.noteName} />}>
    <div className="mx-auto grid w-full max-w-3xl grid-cols-1 gap-4">
      <QueryState query={query}>{packs => packs.length
        ? <>{[...packs].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).map(row => <PackCard key={row.id} row={row} />)}
            <p className="text-sm text-muted-foreground">{text.choose}</p></>
        : <EmptyState title={text.empty} description={text.emptyHint} />}
      </QueryState>
    </div>
  </NoteSurface>;
}

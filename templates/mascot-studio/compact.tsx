import { EmptyState, NoteHeader, NoteSurface, QueryState, useNote, useUi } from '@realiz3r/worka-react';
import { messages } from './messages';
import { PackBubble, PackFace, usePack, type Manifest } from './pack-preview';

function Latest({ manifest, source }: { manifest: Manifest; source: string }) {
  const text = useUi(messages), pack = usePack(source);
  if (pack.error) return <p className="text-sm text-destructive">{text.loadFailed}</p>;
  if (!pack.module) return null;
  return <div className="flex max-w-full flex-col items-center gap-1">
    <PackBubble module={pack.module} manifest={manifest} bodyId={manifest.bodies?.[0]?.id} text={text.shortReply} failedText={text.bubbleFailed} width={230} />
    <PackFace module={pack.module} manifest={manifest} bodyId={manifest.bodies?.[0]?.id} eyesId={manifest.eyes?.[0]?.id} scale={1} label={manifest.name ?? ''} failedText={text.drawFailed} />
    <p className="text-sm font-medium">{manifest.name}</p>
    <p className="text-xs text-muted-foreground">{text.bodies} {manifest.bodies?.length ?? 0} · {text.eyes} {manifest.eyes?.length ?? 0}</p>
  </div>;
}

export default function Compact() {
  const { useQuery, host, metadata } = useNote<typeof import('./actions')>();
  const query = useQuery('packs'), text = useUi(messages);
  return <NoteSurface header={<NoteHeader name={metadata.name || text.noteName} />}>
    <QueryState query={query}>{packs => {
      const latest = [...packs].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
      return latest
        ? <div className="flex h-full items-center justify-center"><Latest manifest={latest.manifest as Manifest} source={latest.source} /></div>
        : <EmptyState title={text.empty} description={text.emptyHint} action={{ label: text.noteName, onPress: () => host.openNote(metadata.id) }} />;
    }}</QueryState>
  </NoteSurface>;
}

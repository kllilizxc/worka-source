import { useCallback, useEffect, useState } from 'react';
import type { NoteLink } from '@dsh-workbench/runtime';
import { Button } from '@realiz3r/worka-ui/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@realiz3r/worka-ui/components/ui/dropdown-menu';
import { useResource, useRuntime } from './internal';
import { NoteIcon } from './note-icon';
import { useMutation } from './use-mutation';
import { QueryState } from './query-state';
import { useUi } from './locale';
import { sdkMessages } from './messages';

export type RecordLinksSnapshot = Record<string, NoteLink[]> | NoteLink[];
const EMPTY_LINKS: NoteLink[] = [];

function selectRecordLinks(data: RecordLinksSnapshot, recordId: string): NoteLink[] {
  if (!recordId) return EMPTY_LINKS;
  if (Array.isArray(data)) return data;
  return data?.[recordId] ?? EMPTY_LINKS;
}

function sameRecordLinks(a: NoteLink[], b: NoteLink[]): boolean {
  return a === b || (a.length === b.length && a.every((link, i) => {
    const other = b[i];
    return link.id === other?.id && link.label === other?.label && link.noteName === other?.noteName
      && link.target.noteId === other?.target.noteId && link.target.recordId === other?.target.recordId
      && JSON.stringify(link.noteIcon) === JSON.stringify(other?.noteIcon);
  }));
}

export function useRecordLinksResource(recordId: string): {
  data: NoteLink[] | undefined;
  loading: boolean;
  stale: boolean;
  error: Error | undefined;
  errorCode: string | undefined;
  revalidate: () => Promise<unknown>;
} {
  const select = useCallback((data: RecordLinksSnapshot) => selectRecordLinks(data, recordId), [recordId]);
  return useResource<RecordLinksSnapshot, NoteLink[]>('record.links', {}, {
    enabled: !!recordId,
    select,
    isEqual: sameRecordLinks,
  });
}

export interface RelatedRecordsProps {
  recordId: string;
  className?: string;
  compact?: boolean;
}

export function RelatedRecords({ recordId, className, compact }: RelatedRecordsProps) {
  const runtime = useRuntime();
  const text = useUi(sdkMessages);
  const query = useRecordLinksResource(recordId);
  const navigation = useMutation();
  const [menuOpen, setMenuOpen] = useState(false);
  useEffect(() => { if (navigation.error) setMenuOpen(true); }, [navigation.error]);
  const links = query.data ?? [];
  const open = (link: NoteLink) => navigation.run(() => runtime.navigation.open(link.target));
  const error = navigation.error && <span role="alert" style={{ overflowWrap: 'anywhere' }}>{text.relatedOpenFailed} {navigation.error.message}</span>;
  if (query.data && !links.length && !query.loading && !query.error) return null;
  const item = (link: NoteLink, menu = false) => {
    const prefix = link.noteName ? `${link.noteName} · ` : '';
    const label = prefix && link.label.startsWith(prefix) ? link.label.slice(prefix.length) : link.label;
    const content = <><NoteIcon icon={link.noteIcon} size={16} />{label}</>;
    return menu ? <DropdownMenuItem key={link.id} onSelect={() => void open(link)}><span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>{content}</span></DropdownMenuItem>
      : <Button key={link.id} size="sm" variant="ghost" aria-label={`${label} ↗`} disabled={navigation.pending} onClick={() => void open(link)}>{content} ↗</Button>;
  };
  if (compact || links.length > 1) return <span className={className} style={{ display: 'inline-flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
    <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}><DropdownMenuTrigger asChild><Button size="sm" variant="ghost" aria-label={text.relatedRecords} disabled={navigation.pending}>{compact ? '↗' : `${text.relatedRecords} (${links.length})`}</Button></DropdownMenuTrigger>
      <DropdownMenuContent align="end" style={{ width: 'min(280px, calc(100vw - 24px))', maxHeight: 'var(--available-height)', overflowY: 'auto' }}>
        {error && <div style={{ padding: 8 }}>{error}</div>}
        <QueryState query={query}>{() => <div aria-label={text.relatedRecords}>{links.map(link => item(link, true))}</div>}</QueryState>
      </DropdownMenuContent>
    </DropdownMenu>
    {!menuOpen && error}
  </span>;
  return <span className={className} aria-label={text.relatedRecords} style={{ display: 'inline-flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
    <QueryState query={query}>{() => links.map(link => item(link))}</QueryState>{error}
  </span>;
}

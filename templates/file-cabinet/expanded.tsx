import { useEffect, useRef, useState } from 'react';
import { Download, FileText, FolderOpen, Plus, Trash2 } from 'lucide-react';
import { defineMessages, NOTE_FILE_MAX_BYTES } from '@realiz3r/worka-runtime';
import { EmptyState, NoteHeader, NoteSurface, QueryState, mutationStatus, useMutation, useNote, useUi } from '@realiz3r/worka-react';
import { Button } from '@/components/ui/button';
import type { CabinetFile } from './model';

const messages = defineMessages('zh', {
  add: '添加文件', drop: '将文件拖到这里', dropHint: '每个文件最多 20 MiB',
  download: '下载', open: '用默认应用打开', reveal: '在 Finder 中显示', remove: '移除',
  confirm: '移除此柜内副本？', cancel: '取消', empty: '文件柜是空的', files: '已保存文件',
  loading: '正在读取文件…', select: '选择文件以预览', unsupported: '此格式可下载查看',
  retry: '重试', dismiss: '取消添加', tooLarge: '文件超过 20 MiB', preview: '文件预览',
  pdfTab: '在新标签页查看 PDF',
}, { en: {
  add: 'Add files', drop: 'Drop files here', dropHint: 'Up to 20 MiB per file',
  download: 'Download', open: 'Open in default app', reveal: 'Show in Finder', remove: 'Remove',
  confirm: 'Remove this copy?', cancel: 'Cancel', empty: 'The cabinet is empty', files: 'Saved files',
  loading: 'Reading file…', select: 'Select a file to preview', unsupported: 'Download to view this format',
  retry: 'Retry', dismiss: 'Cancel upload', tooLarge: 'This file exceeds 20 MiB', preview: 'File preview',
  pdfTab: 'View PDF in a new tab',
} });

type NativeFiles = {
  nativeAvailable?: () => Promise<boolean>;
  openNative?: (ref: { id: string }, operation: 'open' | 'reveal') => Promise<void>;
};
type Upload = { file: File; id: string; error?: string };
type FileAccess = ReturnType<typeof useNote>['files'];
const inlineImage = /^image\/(png|jpeg|gif|webp|avif|bmp)$/;
const kind = (mime: string) => inlineImage.test(mime) ? 'image'
  : mime === 'application/pdf' ? 'pdf'
  : mime.startsWith('audio/') ? 'audio'
  : mime.startsWith('video/') ? 'video'
  : mime.startsWith('text/') ? 'text' : undefined;
const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);

function Preview({ file, read }: { file: CabinetFile; read: FileAccess['read'] }) {
  const t = useUi(messages);
  const mode = kind(file.mime);
  const [data, setData] = useState<{ url?: string; text?: string; error?: string }>();
  useEffect(() => {
    if (!mode) return;
    let active = true;
    let url: string | undefined;
    void read({ id: file.id }).then(bytes => {
      if (!active) return;
      if (mode === 'text') setData({ text: new TextDecoder().decode(bytes.subarray(0, 256 * 1024)) });
      else setData({ url: url = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: file.mime })) });
    }).catch(error => { if (active) setData({ error: errorMessage(error) }); });
    return () => { active = false; if (url) URL.revokeObjectURL(url); };
  }, [file.id, file.mime, mode, read]);

  if (!mode) return <p className="text-sm text-muted-foreground">{t.unsupported}</p>;
  if (!data) return <p role="status" className="text-sm text-muted-foreground">{t.loading}</p>;
  if (data.error) return <p role="alert" className="break-words text-sm text-destructive">{data.error}</p>;
  if (mode === 'text') return <pre className="max-h-[55dvh] overflow-auto whitespace-pre-wrap break-words rounded-lg bg-muted p-3 text-sm">{data.text}{file.size > 256 * 1024 ? '\n…' : ''}</pre>;
  if (mode === 'image') return <img src={data.url} alt={file.name} className="max-h-[55dvh] max-w-full rounded-lg object-contain" onError={() => setData({ error: t.unsupported })} />;
  if (mode === 'audio') return <audio src={data.url} controls aria-label={file.name} className="max-w-full" onError={() => setData({ error: t.unsupported })} />;
  if (mode === 'video') return <video src={data.url} controls playsInline aria-label={file.name} className="max-h-[55dvh] max-w-full" onError={() => setData({ error: t.unsupported })} />;
  return <div className="space-y-2">
    <Button variant="link" asChild className="min-h-11 px-0">
      <a href={data.url} target="_blank" rel="noopener noreferrer">{t.pdfTab}</a>
    </Button>
    <iframe src={data.url} title={file.name} className="h-[55dvh] min-h-56 w-full rounded-lg" />
  </div>;
}

export default function Expanded() {
  const { metadata, useQuery, files, actions } = useNote<typeof import('./actions')>();
  const native: NativeFiles = files as FileAccess & NativeFiles;
  const t = useUi(messages);
  const { format } = useUi();
  const query = useQuery('list', {});
  const [selection, setSelection] = useState<{ id: string; confirming: boolean }>();
  const [hasNative, setHasNative] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [upload, setUpload] = useState<Upload[]>([]);
  const activeUpload = useRef(false);
  const picker = useRef<HTMLInputElement>(null);
  const remove = useMutation(actions.remove, {
    query, key: ({ id }) => id,
    confirm: (entries, { id }) => !entries.some(file => file.id === id),
  });
  const transfer = useMutation();
  const selected = selection?.id;
  const current = query.data?.find(row => row.id === selected);
  const removal = remove.outcomes.find(outcome => outcome.key === selected);
  const removeStatus = mutationStatus(removal);
  const removeError = removeStatus === 'unknown' || removeStatus === 'error' ? removal?.readError ?? removal?.error : undefined;

  useEffect(() => {
    let active = true;
    void native.nativeAvailable?.().then(value => { if (active) setHasNative(value); }).catch(() => {});
    return () => { active = false; };
  }, [native]);

  async function add(entries: Upload[]) {
    if (activeUpload.current || !entries.length) return;
    activeUpload.current = true;
    setUpload(entries);
    let lastId: string | undefined;
    const failed: Upload[] = [];
    try {
      for (const entry of entries) {
        try {
          if (entry.file.size > NOTE_FILE_MAX_BYTES) throw new Error(t.tooLarge);
          const id = `cabinet-upload:${entry.id}`;
          const source = await files.put(entry.file, { requestId: id });
          const saved = await actions.register({ source: { id: source.id }, requestId: entry.id }, { requestId: id });
          lastId = saved.id;
          await files.remove(source);
        } catch (error) {
          failed.push({ ...entry, error: errorMessage(error) });
        }
      }
      if (lastId) {
        const id = lastId;
        // Auto-select only if the user left the preview untouched during upload.
        setSelection(latest => latest === selection ? { id, confirming: false } : latest);
        await query.refresh();
      }
    } finally {
      activeUpload.current = false;
      setUpload(failed);
    }
  }

  function choose(incoming: FileList | null) {
    void add(Array.from(incoming ?? [], file => ({ file, id: crypto.randomUUID() })));
  }

  async function download(file: CabinetFile) {
    const bytes = await files.read({ id: file.id });
    const url = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: 'application/octet-stream' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = file.name;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30_000);
  }

  const busy = upload.some(item => !item.error);
  return <NoteSurface header={<NoteHeader name={metadata.name} />}>
    <div className="mx-auto w-full max-w-4xl space-y-5 px-4 pb-6 sm:px-6">
      <div className={`flex flex-wrap items-center justify-between gap-3 rounded-xl px-4 py-3 ${dragging ? 'bg-accent' : 'bg-muted/45'}`}
        onDragOver={event => {
          if (!event.dataTransfer.types.includes('Files')) return;
          event.preventDefault();
          event.dataTransfer.dropEffect = 'copy';
          setDragging(true);
        }}
        onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false); }}
        onDrop={event => {
          if (!event.dataTransfer.types.includes('Files')) return;
          event.preventDefault();
          event.stopPropagation();
          setDragging(false);
          if (!upload.length) choose(event.dataTransfer.files);
        }}>
        <div><p className="text-sm font-medium">{t.drop}</p><p className="text-xs text-muted-foreground">{t.dropHint}</p></div>
        <Button type="button" className="min-h-11" disabled={busy || upload.length > 0} onClick={() => picker.current?.click()}>
          <Plus size={16} />{t.add}
        </Button>
        <input ref={picker} aria-label={t.add} hidden type="file" multiple onChange={event => { choose(event.currentTarget.files); event.currentTarget.value = ''; }} />
      </div>
      {upload.map(item => <div key={item.id} className="flex flex-wrap items-center gap-2 text-sm">
        <span className="break-all" role="status">{item.file.name} · {item.error || t.loading}</span>
        {item.error && <>
          <Button variant="outline" onClick={() => void add(upload.map(entry => ({ ...entry, error: undefined })))}>{t.retry}</Button>
          <Button variant="ghost" onClick={() => setUpload(existing => existing.filter(entry => entry.id !== item.id))}>{t.dismiss}</Button>
        </>}
      </div>)}
      <QueryState query={query}>{entries => entries.length ? (
        <div className="grid grid-cols-1 gap-5 md:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
          <ul aria-label={t.files} className="min-w-0 space-y-1">
            {entries.map(file => <li key={file.id}>
              <Button variant={file.id === selected ? 'secondary' : 'ghost'} type="button" aria-pressed={file.id === selected}
                className="min-h-11 w-full min-w-0 justify-start gap-2"
                onClick={() => setSelection({ id: file.id, confirming: false })}>
                <FileText size={16} className="shrink-0" />
                <span className="min-w-0 truncate">{file.name}</span>
                <span className="ml-auto shrink-0 text-xs text-muted-foreground">{format.number(Math.ceil(file.size / 1024))} KiB</span>
              </Button>
            </li>)}
          </ul>
          <section aria-label={t.preview} className="min-w-0 space-y-3 rounded-xl bg-muted/35 p-3 sm:p-4">
            {current ? <>
              <h2 className="break-all text-base font-semibold">{current.name}</h2>
              <div className="flex flex-wrap gap-2">
                <Button variant="outline" className="min-h-11" onClick={() => void transfer.run(() => download(current))}>
                  <Download size={16} />{t.download}
                </Button>
                {hasNative && <>
                  <Button variant="outline" className="min-h-11" onClick={() => void transfer.run(() => native.openNative!({ id: current.id }, 'open'))}>{t.open}</Button>
                  <Button variant="outline" className="min-h-11" onClick={() => void transfer.run(() => native.openNative!({ id: current.id }, 'reveal'))}>
                    <FolderOpen size={16} />{t.reveal}
                  </Button>
                </>}
                <Button variant="ghost" className="min-h-11" onClick={() => setSelection({ id: current.id, confirming: !selection?.confirming })}>
                  <Trash2 size={16} />{t.remove}
                </Button>
              </div>
              {selection?.confirming && <div className="flex flex-wrap items-center gap-2">
                <span className="text-sm">{t.confirm}</span>
                <Button variant="destructive" disabled={removeStatus === 'pending' || removeStatus === 'unknown'} onClick={() => void remove.mutate({ id: current.id })}>{t.remove}</Button>
                <Button variant="ghost" onClick={() => setSelection({ id: current.id, confirming: false })}>{t.cancel}</Button>
              </div>}
              {transfer.error && <p role="alert" className="text-sm text-destructive">{transfer.error.message}</p>}
              <Preview key={current.id} file={current} read={files.read} />
            </> : <p className="text-sm text-muted-foreground">{t.select}</p>}
          </section>
        </div>
      ) : <EmptyState title={t.empty} />}</QueryState>
      {removeError && <p role="alert" className="text-sm text-destructive">{removeError.message}</p>}
    </div>
  </NoteSurface>;
}

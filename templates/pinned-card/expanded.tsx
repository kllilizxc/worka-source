import { useEffect, useRef, useState } from 'react';
import { Check, ChevronLeft, ChevronRight, Copy, Download, ImagePlus, MessageCircle, Pencil, Pin, Type } from 'lucide-react';
import { NOTE_FILE_MAX_BYTES } from '@realiz3r/worka-runtime';
import { EmptyState, NoteHeader, NoteSurface, QueryState, useMutation, useNote, useUi } from '@realiz3r/worka-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import type { PinnedCard, PinnedImage, PinnedSource } from './model';
import { MessageMarkdown } from './markdown';
import { messages } from './messages';

const SUPPORTED_IMAGE_MIME = /^image\/(png|jpeg|webp|gif|avif|bmp)$/i;

function sourceLabel(source: PinnedSource | undefined, t: ReturnType<typeof useUi<typeof messages>>): string {
  if (source?.label) return source.label;
  if (source?.role === 'assistant') return t.fromAssistant;
  if (source?.role === 'user') return t.fromUser;
  if (source?.role === 'notice') return t.fromNotice;
  return t.fromConversation;
}

function useImageObjectUrl(image: PinnedImage | undefined) {
  const { files } = useNote<typeof import('./actions')>();
  const [state, setState] = useState<{ id?: string; url?: string; error?: boolean }>({});

  useEffect(() => {
    if (!image) {
      setState({});
      return;
    }
    let active = true;
    let objectUrl: string | undefined;
    void files.read({ id: image.id }).then(bytes => {
      if (!active) return;
      objectUrl = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: image.mime }));
      setState({ id: image.id, url: objectUrl });
    }).catch(() => {
      if (active) setState({ id: image.id, error: true });
    });
    return () => {
      active = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [files, image?.id, image?.mime]);

  if (!image || state.id !== image.id) return { url: undefined, error: false, loading: Boolean(image) };
  return { url: state.url, error: Boolean(state.error), loading: false };
}

function measureImageFile(file: File): Promise<{ width: number; height: number } | undefined> {
  return new Promise(resolve => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img.naturalWidth > 0 && img.naturalHeight > 0 ? { width: img.naturalWidth, height: img.naturalHeight } : undefined);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      resolve(undefined);
    };
    img.src = url;
  });
}

function ImageGallery({
  images,
  activeIndex,
  onIndexChange,
}: {
  images: readonly PinnedImage[];
  activeIndex: number;
  onIndexChange: (index: number) => void;
}) {
  const t = useUi(messages);
  const safeIndex = Math.max(0, Math.min(images.length - 1, activeIndex));
  const current = images[safeIndex];
  const { url, error } = useImageObjectUrl(current);

  if (!current) return null;

  return (
    <div className="space-y-3">
      <div className="relative flex min-h-[240px] items-center justify-center overflow-hidden rounded-xl bg-muted/40 p-3">
        {url ? (
          <img
            src={url}
            alt={current.alt || current.name}
            className="max-h-[62dvh] max-w-full rounded-lg object-contain"
          />
        ) : (
          <p role={error ? 'alert' : 'status'} className={error ? 'text-sm text-destructive' : 'text-sm text-muted-foreground'}>
            {error ? t.imageFailed : t.loadingImage}
          </p>
        )}
        {images.length > 1 && (
          <>
            <Button
              type="button"
              size="icon"
              variant="secondary"
              aria-label={t.prevImage}
              disabled={safeIndex <= 0}
              onClick={() => onIndexChange(safeIndex - 1)}
              className="absolute left-3 top-1/2 -translate-y-1/2 rounded-full shadow-sm"
            >
              <ChevronLeft size={16} />
            </Button>
            <Button
              type="button"
              size="icon"
              variant="secondary"
              aria-label={t.nextImage}
              disabled={safeIndex >= images.length - 1}
              onClick={() => onIndexChange(safeIndex + 1)}
              className="absolute right-3 top-1/2 -translate-y-1/2 rounded-full shadow-sm"
            >
              <ChevronRight size={16} />
            </Button>
            <span className="absolute bottom-3 left-1/2 -translate-x-1/2 rounded-full bg-background/85 px-2.5 py-0.5 text-xs font-medium tabular-nums text-foreground backdrop-blur-sm">
              {`${safeIndex + 1} / ${images.length}`}
            </span>
          </>
        )}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <span className="truncate">{current.alt || current.name}</span>
        {url && (
          <Button variant="ghost" size="sm" asChild>
            <a href={url} download={current.name}>
              <Download size={14} />
              {t.download}
            </a>
          </Button>
        )}
      </div>
    </div>
  );
}

export default function Expanded() {
  const { metadata, useQuery, mutations, files, host } = useNote<typeof import('./actions')>();
  const query = useQuery('get', {});
  const t = useUi(messages);
  const { format } = useUi();
  const setCard = useMutation(mutations.setCard, { query });
  const updateText = useMutation(mutations.updateText, { query });

  const [activeImage, setActiveImage] = useState(0);
  const [editing, setEditing] = useState(false);
  const [draftText, setDraftText] = useState('');
  const [draftCaption, setDraftCaption] = useState('');
  const [copied, setCopied] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string>();
  const [emptyDraft, setEmptyDraft] = useState('');
  const pickerRef = useRef<HTMLInputElement>(null);

  const card = query.data;
  const error = uploadError ?? setCard.error?.message ?? updateText.error?.message;

  useEffect(() => {
    setActiveImage(0);
    setEditing(false);
  }, [card?.kind, card?.images?.length]);

  async function handleImagePick(file: File | undefined, existing?: PinnedCard | null) {
    if (!file) return;
    setUploadError(undefined);
    if (!SUPPORTED_IMAGE_MIME.test(file.type)) {
      setUploadError(t.unsupportedImage);
      return;
    }
    if (file.size > NOTE_FILE_MAX_BYTES) {
      setUploadError(t.tooLarge);
      return;
    }
    setUploading(true);
    try {
      const [bytes, dims] = await Promise.all([
        file.arrayBuffer().then(buf => new Uint8Array(buf)),
        measureImageFile(file),
      ]);
      const info = await files.put(bytes, {
        name: file.name || 'image.png',
        mime: file.type,
        requestId: `pin-img:${crypto.randomUUID()}`,
      });
      const pinnedImage: PinnedImage = {
        ...info,
        ...(dims ? { width: dims.width, height: dims.height } : {}),
        ...(file.name ? { alt: file.name } : {}),
      };
      const nextImages = existing?.kind === 'message'
        ? [...(existing.images ?? []), pinnedImage].slice(0, 12)
        : [pinnedImage];
      await setCard.mutate({
        kind: existing?.kind === 'message' ? 'message' : 'image',
        ...(existing?.text !== undefined ? { text: existing.text } : {}),
        ...(existing?.caption !== undefined ? { caption: existing.caption } : {}),
        images: nextImages,
        ...(existing?.source ? { source: existing.source } : {}),
      });
    } catch (cause) {
      setUploadError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setUploading(false);
    }
  }

  async function handleCopy(text: string) {
    await host.copyText(text);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  }

  function startEdit(current: PinnedCard) {
    setDraftText(current.text ?? '');
    setDraftCaption(current.caption ?? '');
    setEditing(true);
  }

  async function commitEdit(current: PinnedCard) {
    const trimmedCaption = draftCaption.trim();
    const ok = await updateText.mutate({
      ...(current.kind === 'message' ? { text: draftText } : {}),
      caption: trimmedCaption,
    });
    if (ok) setEditing(false);
  }

  return (
    <NoteSurface header={<NoteHeader name={metadata.name || t.noteName} />}>
      <input
        ref={pickerRef}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/gif,image/avif,image/bmp"
        hidden
        onChange={event => {
          const picked = event.target.files?.[0];
          event.target.value = '';
          void handleImagePick(picked, card);
        }}
      />
      <div className="mx-auto w-full max-w-2xl space-y-5">
        <QueryState query={query}>
          {current => {
            if (!current) {
              return (
                <div className="space-y-6">
                  <EmptyState
                    title={t.emptyTitle}
                    description={t.emptyDescription}
                    action={{ label: t.chooseImage, onPress: () => pickerRef.current?.click() }}
                  />
                  <form
                    className="space-y-3 rounded-xl bg-card p-4"
                    onSubmit={async event => {
                      event.preventDefault();
                      const text = emptyDraft.trim();
                      if (!text) return;
                      if (await setCard.mutate({ kind: 'message', text })) setEmptyDraft('');
                    }}
                  >
                    <Textarea
                      aria-label={t.messagePlaceholder}
                      placeholder={t.messagePlaceholder}
                      rows={4}
                      value={emptyDraft}
                      onChange={event => setEmptyDraft(event.target.value)}
                    />
                    <div className="flex justify-end">
                      <Button type="submit" size="sm" disabled={!emptyDraft.trim() || setCard.status === 'pending'}>
                        <Type size={14} />
                        {t.pinText}
                      </Button>
                    </div>
                  </form>
                </div>
              );
            }

            const hasSourceSession = Boolean(current.source?.sessionId);
            const metaText = [
              current.source ? sourceLabel(current.source, t) : (current.kind === 'image' ? t.pinnedImage : t.pinnedMessage),
              current.source?.pinnedAt ? format.dateTime(current.source.pinnedAt, { dateStyle: 'medium', timeStyle: 'short' }) : undefined,
            ].filter(Boolean).join(' · ');

            return (
              <div className="space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
                    <Pin size={13} className="shrink-0 text-primary" aria-hidden="true" />
                    <span className="truncate">{metaText}</span>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {hasSourceSession && (
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        onClick={() => void host.openSession(current.source!.sessionId!)}
                      >
                        <MessageCircle size={14} />
                        {t.openSource}
                      </Button>
                    )}
                    {current.kind === 'message' && current.text && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => void handleCopy(current.text!)}
                      >
                        {copied ? <Check size={14} /> : <Copy size={14} />}
                        {copied ? t.copied : t.copyText}
                      </Button>
                    )}
                    {current.kind === 'image' && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        disabled={uploading}
                        onClick={() => pickerRef.current?.click()}
                      >
                        <ImagePlus size={14} />
                        {t.replaceImage}
                      </Button>
                    )}
                    {!editing && (
                      <Button type="button" variant="ghost" size="sm" onClick={() => startEdit(current)}>
                        <Pencil size={14} />
                        {t.edit}
                      </Button>
                    )}
                  </div>
                </div>

                {current.images && current.images.length > 0 && (
                  <ImageGallery
                    images={current.images}
                    activeIndex={activeImage}
                    onIndexChange={setActiveImage}
                  />
                )}

                {editing ? (
                  <form
                    className="space-y-3 rounded-xl bg-card p-4"
                    onSubmit={event => {
                      event.preventDefault();
                      void commitEdit(current);
                    }}
                  >
                    {current.kind === 'message' && (
                      <Textarea
                        aria-label={t.messagePlaceholder}
                        rows={8}
                        value={draftText}
                        onChange={event => setDraftText(event.target.value)}
                      />
                    )}
                    <Input
                      aria-label={t.captionPlaceholder}
                      placeholder={t.captionPlaceholder}
                      maxLength={1000}
                      value={draftCaption}
                      onChange={event => setDraftCaption(event.target.value)}
                    />
                    <div className="flex justify-end gap-2">
                      <Button type="button" variant="ghost" size="sm" onClick={() => setEditing(false)}>
                        {t.cancel}
                      </Button>
                      <Button type="submit" size="sm" disabled={updateText.status === 'pending'}>
                        {t.save}
                      </Button>
                    </div>
                  </form>
                ) : (
                  <>
                    {current.kind === 'message' && current.text && (
                      <div className="rounded-xl bg-card p-5">
                        <MessageMarkdown text={current.text} />
                      </div>
                    )}
                    {current.caption && (
                      <p className="rounded-lg bg-muted/50 px-3.5 py-2.5 text-sm leading-relaxed text-foreground">
                        {current.caption}
                      </p>
                    )}
                  </>
                )}
              </div>
            );
          }}
        </QueryState>
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      </div>
    </NoteSurface>
  );
}

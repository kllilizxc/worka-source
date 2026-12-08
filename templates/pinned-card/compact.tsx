import { useEffect, useState } from 'react';
import { ImageIcon, Pin } from 'lucide-react';
import { EmptyState, QueryState, useNote, useUi } from '@realiz3r/worka-react';
import type { PinnedImage, PinnedSource } from './model';
import { bytesToDataUrl, compactMessageSnippet } from './markdown';
import { messages } from './messages';

function useCompactImageDataUrl(image: PinnedImage | undefined) {
  const { files } = useNote<typeof import('./actions')>();
  const [state, setState] = useState<{ id?: string; url?: string; failed?: boolean }>({});

  useEffect(() => {
    if (!image) {
      setState({});
      return;
    }
    let active = true;
    void files.read({ id: image.id }).then(bytes => {
      if (!active) return;
      setState({ id: image.id, url: bytesToDataUrl(bytes, image.mime) });
    }).catch(() => {
      if (active) setState({ id: image.id, failed: true });
    });
    return () => { active = false; };
  }, [files, image?.id, image?.mime]);

  if (!image || state.id !== image.id) return { url: undefined, failed: false, loading: Boolean(image) };
  return { url: state.url, failed: Boolean(state.failed), loading: false };
}

function sourceLabel(source: PinnedSource | undefined, t: ReturnType<typeof useUi<typeof messages>>): string {
  if (source?.label) return source.label;
  if (source?.role === 'assistant') return t.fromAssistant;
  if (source?.role === 'user') return t.fromUser;
  if (source?.role === 'notice') return t.fromNotice;
  return t.pinnedMessage;
}

function CompactImageCard({ images, caption, title }: {
  images: readonly PinnedImage[];
  caption?: string;
  title: string;
}) {
  const t = useUi(messages);
  const lead = images[0];
  const { url, failed } = useCompactImageDataUrl(lead);
  const label = caption?.trim() || lead?.alt?.trim() || '';

  return (
    <div className="relative flex h-full w-full items-center justify-center overflow-hidden bg-muted/40">
      {url ? (
        <img
          src={url}
          alt={label || title || t.pinnedImage}
          draggable={false}
          className="h-full w-full object-cover"
        />
      ) : (
        <div className="flex flex-col items-center gap-1.5 px-4 text-center text-muted-foreground">
          <ImageIcon size={22} aria-hidden="true" />
          <span className="text-xs">{failed ? t.imageFailed : t.loadingImage}</span>
        </div>
      )}
      {images.length > 1 && (
        <span className="pointer-events-none absolute right-2 top-2 inline-flex items-center rounded-full bg-background/80 px-2 py-0.5 text-[11px] font-medium tabular-nums text-foreground backdrop-blur-sm">
          {t.imageCount.replace('{count}', String(images.length))}
        </span>
      )}
      {label && (
        <div className="pointer-events-none absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/65 via-black/30 to-transparent px-3 pb-2.5 pt-6">
          <p className="line-clamp-2 break-words text-xs font-medium leading-snug text-white">
            {label}
          </p>
        </div>
      )}
    </div>
  );
}

function CompactMessageCard({ text, caption, images, source }: {
  text?: string;
  caption?: string;
  images?: readonly PinnedImage[];
  source?: PinnedSource;
}) {
  const t = useUi(messages);
  const leadImage = images?.[0];
  const { url: thumbUrl } = useCompactImageDataUrl(leadImage);
  const snippet = compactMessageSnippet(text || caption || '');
  const meta = sourceLabel(source, t);

  return (
    <div className="flex h-full min-h-0 w-full flex-col justify-between gap-2.5 p-4">
      <div className="flex min-w-0 items-center gap-1.5 text-muted-foreground">
        <Pin size={12} className="shrink-0 text-primary" aria-hidden="true" />
        <span className="truncate text-[11px] font-medium">{meta}</span>
      </div>
      <div className="flex min-h-0 flex-1 items-start gap-2.5 overflow-hidden">
        <p className="min-w-0 flex-1 line-clamp-6 whitespace-pre-line break-words text-[13px] leading-relaxed text-foreground">
          {snippet || t.pinnedMessage}
        </p>
        {leadImage && (
          <div className="relative h-14 w-14 shrink-0 overflow-hidden rounded-lg bg-muted">
            {thumbUrl ? (
              <img src={thumbUrl} alt={leadImage.alt || leadImage.name} draggable={false} className="h-full w-full object-cover" />
            ) : (
              <div className="grid h-full w-full place-items-center text-muted-foreground">
                <ImageIcon size={16} aria-hidden="true" />
              </div>
            )}
            {images && images.length > 1 && (
              <span className="absolute bottom-0.5 right-0.5 rounded bg-black/65 px-1 text-[10px] font-medium tabular-nums text-white">
                +{images.length - 1}
              </span>
            )}
          </div>
        )}
      </div>
      {caption && text && (
        <p className="truncate text-[11px] text-muted-foreground">{caption}</p>
      )}
    </div>
  );
}

export default function Compact() {
  const { useQuery, host, metadata } = useNote<typeof import('./actions')>();
  const query = useQuery('get', {});
  const t = useUi(messages);

  return (
    <div className="h-full w-full min-h-0 min-w-0 overflow-hidden bg-background text-foreground">
      <QueryState query={query}>
        {card => {
          if (!card) {
            return (
              <div className="flex h-full w-full items-center justify-center p-3">
                <EmptyState
                  title={t.emptyTitle}
                  description={t.emptyDescription}
                  action={{ label: t.chooseImage, onPress: () => void host.openNote(metadata.id) }}
                />
              </div>
            );
          }
          if (card.kind === 'image' && card.images?.length) {
            return <CompactImageCard images={card.images} caption={card.caption} title={metadata.name} />;
          }
          return (
            <CompactMessageCard
              text={card.text}
              caption={card.caption}
              images={card.images}
              source={card.source}
            />
          );
        }}
      </QueryState>
    </div>
  );
}

import { defineMessages } from '@realiz3r/worka-runtime';
import { Button } from '@/components/ui/button';
import { ArrowUpRight } from 'lucide-react';
import { useNote, useUi } from '@realiz3r/worka-react';

const sheets = [0, 1, 2];
const messages = defineMessages('zh', { count: '{count} 个文件', open: '打开文件柜' },
  { en: { count: '{count} files', open: 'Open file cabinet' } });

export default function Compact() {
  const { metadata, host, useQuery } = useNote<typeof import('./actions')>();
  const { data } = useQuery('list', {});
  const { format } = useUi();
  const ui = useUi(messages);
  return (
    <Button variant="ghost" type="button" data-worka-compact-hover="" aria-label={ui.open}
      onClick={event => { event.stopPropagation(); void host.openNote(metadata.id); }}
      className="group relative hover:bg-transparent flex h-full min-h-0 w-full flex-col items-center justify-center gap-2 rounded-xl px-5 py-3 focus-visible:outline-2 focus-visible:outline-offset-[-4px] focus-visible:outline-ring">
      <span aria-hidden="true" className="relative block h-[112px] w-[172px]">
        <span className="absolute left-1 top-4 h-7 w-20 rounded-t-xl bg-primary/35" />
        <span className="absolute inset-x-1 bottom-1 top-7 rounded-xl bg-primary/35 shadow-sm" />
        {sheets.slice(0, Math.min(data?.length ?? 0, 3)).map(index => (
          <span key={index}
            style={{ insetInline: 31 - index * 5, top: 31 + index * 4, rotate: `${(index - 1) * 7}deg` }}
            className="absolute h-16 rounded-lg bg-card p-3 shadow-sm motion-safe:transition-transform motion-safe:duration-200 group-hover:-translate-y-3 group-focus-visible:-translate-y-3 [html[data-worka-card-hover]_&]:-translate-y-3">
            <span className="block h-1 w-5 rounded-full bg-primary/30" />
          </span>
        ))}
        <span className="absolute inset-x-0 bottom-0 top-12 grid place-items-center rounded-2xl bg-linear-to-br from-accent to-primary/45 shadow-sm">
          <ArrowUpRight size={19} className="text-accent-foreground" />
        </span>
      </span>
      <span className="max-w-full truncate text-sm font-semibold">{metadata.name}</span>
      {data && <span className="text-xs tabular-nums text-muted-foreground">{ui.count.replace('{count}', format.number(data.length))}</span>}
    </Button>
  );
}

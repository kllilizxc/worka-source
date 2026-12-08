import { Fragment, type ReactNode } from 'react';

export function bytesToDataUrl(bytes: Uint8Array, mime: string): string {
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    binary += String.fromCharCode(...slice);
  }
  return `data:${mime};base64,${btoa(binary)}`;
}

export function compactMessageSnippet(markdown: string): string {
  return markdown
    .replace(/```[\s\S]*?```/g, match => {
      const inner = match.replace(/^```[^\n]*\n?/, '').replace(/\n?```$/, '').trim();
      return inner ? inner.split('\n')[0] ?? '' : '';
    })
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^[ \t]{0,3}#{1,6}[ \t]+/gm, '')
    .replace(/^[ \t]{0,3}>[ \t]?/gm, '')
    .replace(/(\*\*|__|~~|`)/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function safeHref(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    const { protocol } = new URL(trimmed);
    return protocol === 'http:' || protocol === 'https:' || protocol === 'mailto:' ? trimmed : undefined;
  } catch {
    return undefined;
  }
}

function renderInline(text: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  const pattern = /(`[^`\n]+`|\*\*[^*\n]+\*\*|__[^_\n]+__|~~[^~\n]+~~|\*[^*\n]+\*|\[([^\]]+)\]\(([^)\s]+)\))/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let key = 0;
  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIndex) nodes.push(text.slice(lastIndex, match.index));
    const token = match[0];
    if (token.startsWith('`')) {
      nodes.push(<code key={key++} className="rounded bg-muted px-1 py-0.5 font-mono text-[0.88em]">{token.slice(1, -1)}</code>);
    } else if (token.startsWith('**') || token.startsWith('__')) {
      nodes.push(<strong key={key++} className="font-semibold">{renderInline(token.slice(2, -2))}</strong>);
    } else if (token.startsWith('~~')) {
      nodes.push(<del key={key++} className="text-muted-foreground">{renderInline(token.slice(2, -2))}</del>);
    } else if (token.startsWith('*')) {
      nodes.push(<em key={key++}>{renderInline(token.slice(1, -1))}</em>);
    } else if (match[2] !== undefined && match[3] !== undefined) {
      const href = safeHref(match[3]);
      if (href) {
        nodes.push(
          <a key={key++} href={href} target="_blank" rel="noopener noreferrer" className="text-primary underline underline-offset-2 hover:opacity-80">
            {match[2]}
          </a>,
        );
      } else {
        nodes.push(match[2]);
      }
    }
    lastIndex = pattern.lastIndex;
  }
  if (lastIndex < text.length) nodes.push(text.slice(lastIndex));
  return nodes;
}

export function MessageMarkdown({ text }: { text: string }) {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const blocks: ReactNode[] = [];
  let index = 0;
  let key = 0;

  while (index < lines.length) {
    const line = lines[index]!;
    if (!line.trim()) {
      index++;
      continue;
    }

    const fence = /^```([^\n]*)$/.exec(line.trim());
    if (fence) {
      const codeLines: string[] = [];
      index++;
      while (index < lines.length && !/^```/.test(lines[index]!.trim())) {
        codeLines.push(lines[index]!);
        index++;
      }
      if (index < lines.length) index++;
      blocks.push(
        <pre key={key++} className="overflow-x-auto rounded-lg bg-muted p-3 font-mono text-xs leading-relaxed text-foreground">
          <code>{codeLines.join('\n')}</code>
        </pre>,
      );
      continue;
    }

    const heading = /^(#{1,4})\s+(.+)$/.exec(line);
    if (heading) {
      const level = heading[1]!.length;
      const cls = level === 1
        ? 'text-lg font-semibold leading-snug'
        : level === 2
          ? 'text-base font-semibold leading-snug'
          : 'text-sm font-semibold leading-snug';
      blocks.push(<p key={key++} className={cls}>{renderInline(heading[2]!)}</p>);
      index++;
      continue;
    }

    if (/^[-*_]{3,}\s*$/.test(line.trim())) {
      blocks.push(<hr key={key++} className="border-border/60" />);
      index++;
      continue;
    }

    if (/^>\s?/.test(line)) {
      const quoteLines: string[] = [];
      while (index < lines.length && /^>\s?/.test(lines[index]!)) {
        quoteLines.push(lines[index]!.replace(/^>\s?/, ''));
        index++;
      }
      blocks.push(
        <blockquote key={key++} className="border-l-2 border-primary/40 pl-3 text-sm leading-relaxed text-muted-foreground">
          {quoteLines.map((item, idx) => (
            <Fragment key={idx}>
              {idx > 0 && <br />}
              {renderInline(item)}
            </Fragment>
          ))}
        </blockquote>,
      );
      continue;
    }

    if (/^[ \t]*[-*+]\s+/.test(line)) {
      const items: string[] = [];
      while (index < lines.length && /^[ \t]*[-*+]\s+/.test(lines[index]!)) {
        items.push(lines[index]!.replace(/^[ \t]*[-*+]\s+/, ''));
        index++;
      }
      blocks.push(
        <ul key={key++} className="list-disc space-y-1 pl-5 text-sm leading-relaxed">
          {items.map((item, idx) => <li key={idx} className="break-words">{renderInline(item)}</li>)}
        </ul>,
      );
      continue;
    }

    if (/^[ \t]*\d+\.\s+/.test(line)) {
      const items: string[] = [];
      while (index < lines.length && /^[ \t]*\d+\.\s+/.test(lines[index]!)) {
        items.push(lines[index]!.replace(/^[ \t]*\d+\.\s+/, ''));
        index++;
      }
      blocks.push(
        <ol key={key++} className="list-decimal space-y-1 pl-5 text-sm leading-relaxed">
          {items.map((item, idx) => <li key={idx} className="break-words">{renderInline(item)}</li>)}
        </ol>,
      );
      continue;
    }

    const paragraph: string[] = [line];
    index++;
    while (
      index < lines.length
      && lines[index]!.trim()
      && !/^```/.test(lines[index]!.trim())
      && !/^(#{1,4})\s+/.test(lines[index]!)
      && !/^>\s?/.test(lines[index]!)
      && !/^[ \t]*[-*+]\s+/.test(lines[index]!)
      && !/^[ \t]*\d+\.\s+/.test(lines[index]!)
      && !/^[-*_]{3,}\s*$/.test(lines[index]!.trim())
    ) {
      paragraph.push(lines[index]!);
      index++;
    }
    blocks.push(
      <p key={key++} className="break-words text-sm leading-relaxed text-foreground">
        {paragraph.map((item, idx) => (
          <Fragment key={idx}>
            {idx > 0 && <br />}
            {renderInline(item)}
          </Fragment>
        ))}
      </p>,
    );
  }

  return <div className="space-y-2.5">{blocks}</div>;
}

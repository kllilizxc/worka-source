import { fromMarkdown } from 'mdast-util-from-markdown';
import type { Nodes } from 'mdast';
import { unopenableWorkbenchLink, workbenchPageUrl } from './workbench-page-link';

type LinkEdit = { start: number; end: number; value: string };

function linkEdits(text: string, documentHref: string): LinkEdit[] {
  // Most streaming text has no internal destination. Avoid building an AST.
  if (!/\]\(|\]:/.test(text)) return [];
  const edits: LinkEdit[] = [];
  const tree = fromMarkdown(text);
  const unavailableDefinitions = new Set<string>();
  for (const node of tree.children) if (node.type === 'definition' && unopenableWorkbenchLink(node.url, documentHref)) unavailableDefinitions.add(node.identifier.toLowerCase());
  function visit(node: Nodes) {
    if (node.type === 'linkReference' && unavailableDefinitions.has(node.identifier.toLowerCase())) {
      const start = node.position?.start.offset, end = node.position?.end.offset;
      const first = node.children[0]?.position?.start.offset, last = node.children.at(-1)?.position?.end.offset;
      if (start !== undefined && end !== undefined) edits.push({ start, end, value: first !== undefined && last !== undefined ? text.slice(first, last) : '' });
      return;
    }
    if (node.type === 'link' || node.type === 'definition') {
      const href = workbenchPageUrl(node.url, documentHref);
      const start = node.position?.start.offset, end = node.position?.end.offset;
      // Unresolvable or foreign Worka-shaped addresses have no usable target.
      // Keep their visible label, but do not present a dead or misleading link.
      const unavailable = unopenableWorkbenchLink(node.url, documentHref);
      if (unavailable && node.type === 'link' && start !== undefined && end !== undefined) {
        const first = node.children[0]?.position?.start.offset, last = node.children.at(-1)?.position?.end.offset;
        edits.push({ start, end, value: first !== undefined && last !== undefined ? text.slice(first, last) : '' });
        return;
      }
      if (href && start !== undefined && end !== undefined) {
        // The parser excludes code, images and incomplete links. Locate only
        // this parsed destination, preserving its label and optional title.
        const labelEnd = node.type === 'link' ? node.children.at(-1)?.position?.end.offset ?? start + 1 : start;
        const suffix = text.slice(labelEnd, end);
        const prefix = node.type === 'link' ? /^\]\(\s*/.exec(suffix) : /^ {0,3}\[(?:\\.|[^\]\\])*\]:\s*/.exec(suffix);
        if (prefix) {
          const at = labelEnd + prefix[0].length;
          let to = at;
          if (text[at] === '<') {
            to = text.indexOf('>', at + 1) + 1;
          } else {
            let depth = 0;
            for (; to < end; to++) {
              const char = text[to];
              if (char === '\\') { to++; continue; }
              if (char === '(') depth++;
              else if (char === ')') { if (!depth) break; depth--; }
              else if (/\s/.test(char!)) break;
            }
          }
          if (to > at && to <= end) edits.push({ start: at, end: to, value: `<${href}>` });
        }
      }
    }
    if ('children' in node) for (const child of node.children) visit(child);
  }
  visit(tree);
  return edits.sort((a, b) => a.start - b.start);
}

/** Parse the complete Markdown document, so split blocks retain fence context. */
export function homeMarkdownLinkBlocks(blocks: readonly string[], documentHref: string): string[] {
  const source = blocks.join(''), edits = linkEdits(source, documentHref);
  if (!edits.length) return [...blocks];
  let text = source;
  for (const edit of [...edits].reverse()) text = text.slice(0, edit.start) + edit.value + text.slice(edit.end);
  const boundary = (offset: number) => {
    let shift = 0;
    for (const edit of edits) {
      if (offset <= edit.start) break;
      // A destination crossing a block boundary belongs to its opening block.
      if (offset < edit.end) return edit.start + shift + edit.value.length;
      shift += edit.value.length - (edit.end - edit.start);
    }
    return offset + shift;
  };
  let offset = 0;
  return blocks.map(block => {
    const start = offset; offset += block.length;
    return text.slice(boundary(start), boundary(offset));
  });
}

/** Native Markdown accepts absolute URLs or file paths, not Workbench routes. */
export function homeMarkdownLinks(text: string, documentHref: string): string {
  return homeMarkdownLinkBlocks([text], documentHref)[0]!;
}

export function homeMarkdownFormatter(documentHref: string | (() => string)) {
  const href = typeof documentHref === 'string' ? () => documentHref : documentHref;
  return Object.assign((text: string) => homeMarkdownLinks(text, href()), {
    blocks: (blocks: readonly string[]) => homeMarkdownLinkBlocks(blocks, href()),
    key: href,
  });
}

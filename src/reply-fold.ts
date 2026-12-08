export const REPLY_FOLD_PROMPT = '简短回复直接发。用户明确索要明细或核验依据时，在正文完整列出所问内容，不写单独一行 `---`。只有较长的补充材料需要按需展开时，才用一行 `---` 分两版：上方用 1–2 句口语（≤60字）说清结果、卡点或关键链接，下方写独立完整的详情版（展开直接替换上方）。';

const FENCE_RE = /^\s*(`{3,}|~{3,})/;
const DIVIDER_RE = /^\s*---\s*$/;
const BLOCK_END_RE = /^\s*(?:`{3,}|~{3,})|^\s*\|.*\|\s*$|^\s{0,3}#{1,6}\s|^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/;

export interface FoldReplyResult {
  readonly brief: string;
  readonly expanded: string;
  readonly hiddenBlocks: number;
}

export function appendFoldMarker(md: string, href: string): string {
  const marker = `[…](<${href}>)`;
  const trimmed = md.trimEnd();
  if (!trimmed) return md;
  const lastLine = trimmed.split('\n').findLast(line => line.trim().length > 0) ?? '';
  return BLOCK_END_RE.test(lastLine) ? `${trimmed}\n\n${marker}` : `${trimmed} ${marker}`;
}

export function foldReply(md: string): FoldReplyResult | null {
  const lines = md.replace(/\r\n/g, '\n').split('\n');
  let start = 0;
  while (start < lines.length && (!lines[start]!.trim() || DIVIDER_RE.test(lines[start]!))) start++;
  let fence: { char: string; len: number } | undefined;
  let splitAt = -1;
  for (let i = start; i < lines.length; i++) {
    const line = lines[i]!;
    if (fence) {
      const trimmed = line.trim();
      if (trimmed.length >= fence.len && [...trimmed].every(c => c === fence!.char)) fence = undefined;
      continue;
    }
    const m = FENCE_RE.exec(line);
    if (m) {
      const mark = m[1]!;
      fence = { char: mark[0]!, len: mark.length };
      continue;
    }
    if (DIVIDER_RE.test(line)) {
      splitAt = i;
      break;
    }
  }
  if (splitAt < 0) return null;
  const brief = lines.slice(start, splitAt).join('\n').trim();
  let afterStart = splitAt + 1;
  while (afterStart < lines.length && (!lines[afterStart]!.trim() || DIVIDER_RE.test(lines[afterStart]!))) afterStart++;
  const expanded = lines.slice(afterStart).join('\n').trim();
  if (!brief || !expanded) return null;
  const hiddenBlocks = Math.max(1, expanded.split(/\n\s*\n/).filter(block => block.trim().length > 0).length);
  return { brief, expanded, hiddenBlocks };
}

/** Return only the brief portion of a `---` folded reply, including already-flattened single-line previews. */
export function briefReply(md: string): string {
  const folded = foldReply(md);
  if (folded) return folded.brief;
  let inCode = false;
  for (let i = 0; i <= md.length - 5; i++) {
    if (md[i] === '`') {
      inCode = !inCode;
      continue;
    }
    if (!inCode && md.startsWith(' --- ', i)) {
      const before = md.slice(0, i).trim();
      const after = md.slice(i + 5).trim();
      if (before && after) return before;
    }
  }
  return md;
}

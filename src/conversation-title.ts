const pendingEn = 'Awaiting a topic';
const pendingZh = '待明确主题';

export function pendingConversationTitle(locale?: string) {
  return /^en(?:-|$)/i.test(locale ?? '') ? pendingEn : pendingZh;
}

const pairedQuotes: Readonly<Record<string, string>> = { '「': '」', '『': '』', '《': '》', '“': '”', '（': '）', '(': ')' };

function firstClause(text: string): string {
  const closers: string[] = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (closers.at(-1) === ch) { closers.pop(); continue; }
    const closer = pairedQuotes[ch];
    if (closer && text.indexOf(closer, i + 1) !== -1) { closers.push(closer); continue; }
    if (closers.length > 0) continue;
    if (/[，,。！？!?；;：:]/u.test(ch) || (ch === '.' && (i + 1 === text.length || /\s/u.test(text[i + 1]!)))) {
      return text.slice(0, i).trim();
    }
  }
  return text.trim();
}

/** A temporary subject until native title generation or a user rename supplies one. */
export function provisionalConversationTitle(content: string): string | undefined {
  const line = content.split(/\r?\n/u).map(part => part.trim().replace(/^#{1,6}\s+/u, '').trim()).find(Boolean);
  if (!line) return undefined;
  // A request is often a whole instruction. Remove common framing, keeping its
  // subject, and stop before the first additional instruction or qualification.
  let subject = line.replace(/\s+/gu, ' ').trim();
  const framing = /^(?:(?:请(?!假|示|柬|帖|愿)|麻烦|劳驾|帮我|替我|给我|为我|在(?:当前)?(?:工作区|工作空间)(?:中|里|内)?|(?:编写|撰写|起草|写(?!作)|创建|生成|整理|制作|准备)(?:一份|一个|一篇|一段|一些)?|关于)\s*|(?:please|could you|can you|would you|help me|for me|in (?:the )?(?:workspace|working directory)|(?:write|create|draft|prepare|make|produce|generate)(?:\s+(?:a|an|the))?(?:\s+(?:short|brief|detailed|concise))?)\b\s*)/iu;
  while (framing.test(subject)) subject = subject.replace(framing, '').replace(/^[\s,，:：]+/u, '');
  subject = firstClause(subject);
  subject = subject.replace(/的(?:简短|简要|详细|具体|完整)(?=建议|清单|报告|计划|说明|总结)/gu, '');
  if (!subject) return undefined;

  // A CJK glyph takes roughly as much visual space as 2.5 Latin characters.
  // Count code points, not UTF-16 units, so truncation cannot split a surrogate pair.
  let width = 0;
  const characters = Array.from(subject);
  let end = 0;
  for (const character of characters) {
    const nextWidth = width + (/\p{Script=Han}|\p{Script=Hiragana}|\p{Script=Katakana}|\p{Script=Hangul}/u.test(character) ? 2.5 : 1);
    if (nextWidth > 40) break;
    width = nextWidth;
    end += 1;
  }
  if (end === characters.length) return subject;
  let prefix = characters.slice(0, end).join('').trimEnd();
  if (/[a-z0-9]$/iu.test(prefix) && /^[a-z0-9]/iu.test(characters[end]!)) {
    prefix = prefix.replace(/\s+\S+$/u, '') || prefix;
  }
  return `${prefix}…`;
}

/** Common standalone acknowledgements carry no subject. Keep short real topics (SQL, VPN, PR #42). */
const acknowledgements = new Set([
  '', '继续', '好的', '好', '嗯', '可以', '行', '接着做', '请继续', '新对话',
  pendingEn.toLowerCase(), pendingZh, 'continue', 'please continue', 'go on', 'go ahead', 'ok', 'okay', 'yes', 'new conversation',
]);

export function isUntopicalTitle(title?: string): boolean {
  return acknowledgements.has((title ?? '').trim().toLowerCase().replace(/[.!?,。，？！…]+$/u, '').trim());
}

import { fromMarkdown } from 'mdast-util-from-markdown';
import { validNextStepCommand } from './next-step-contract';

/** Private reply protocol. Only trailing forms outside Markdown code are commands. */
export type HomeNotebookBlock = { kind: 'replace'; markdown: string }
  | { kind: 'edit'; pairs: readonly { old: string; new: string }[]; invalid?: string };

const forms = [
  { open: '<worka:notebook>', close: '</worka:notebook>', kind: 'replace' },
  { open: '<worka:notebook-edit>', close: '</worka:notebook-edit>', kind: 'edit' },
  { open: '<worka:remember>', close: '</worka:remember>', kind: 'remember' },
  { open: '<worka:suggestion>', close: '</worka:suggestion>', kind: 'suggestion' },
  { open: '<worka:report>', close: '</worka:report>', kind: 'report' },
  { open: '<worka:todos>', close: '</worka:todos>', kind: 'todos' },
  { open: '<worka:silent>', close: '</worka:silent>', kind: 'silent' },
] as const;

const selfClosingSilent = /^<(?:worka:)?silent\s*\/>/;
const partialPrefix = /(?:^|\n)<(?:w(?:o(?:r(?:k(?:a)?)?)?)?|s(?:i(?:l(?:e(?:n(?:t(?:\s*\/?)?)?)?)?)?)?)?$/;
const hasPrivateTag = (value: string) => value.includes('<worka:') || /(?:^|\n)<silent\s*\/>/.test(value);
const controlToken = /<ctrl\d+>/g;
const hasTrailingControlToken = (value: string) => /(?:<ctrl\d+>)+\s*$/.test(value);
const ignorableGap = (value: string) => value.replace(controlToken, '').trim() === '';
const answerMarker = '<worka:answer>';
const answerLineEnd = /^[ \t]*(?:\r?\n|\r?$)/;

function edit(body: string): Extract<HomeNotebookBlock, { kind: 'edit' }> {
  const pairs: { old: string; new: string }[] = [];
  let offset = 0;
  while (offset < body.length) {
    const rest = body.slice(offset);
    if (!rest.trim()) break;
    const match = /^\s*<worka:old>([\s\S]*?)<\/worka:old>\s*<worka:new>([\s\S]*?)<\/worka:new>/.exec(rest);
    if (!match) return { kind: 'edit', pairs, invalid: '编辑块必须包含完整的 worka:old / worka:new 对' };
    pairs.push({ old: match[1]!, new: match[2]! });
    offset += match[0].length;
  }
  return pairs.length ? { kind: 'edit', pairs } : { kind: 'edit', pairs, invalid: '编辑块没有 worka:old / worka:new 对' };
}

type Candidate = { start: number; end: number; block?: HomeNotebookBlock; remember?: string; suggestion?: string; todos?: string; report?: string; silent?: true; incomplete?: true; opener?: true };

/**
 * A standalone answer marker starts public prose; private line-start openers
 * cut its tail, and a later standalone answer marker supersedes an aborted draft.
 * Partial openers are withheld until completed or proven literal.
 * Only complete trailing private blocks apply; Markdown code remains literal.
 */
function stripUnprotectedTrailingControlTokens(value: string, baseOffset: number, code: readonly { start: number; end: number }[]): string {
  const match = /((?:<ctrl\d+>)+)(\s*)$/.exec(value);
  if (!match) return value;
  const tokenStart = baseOffset + match.index;
  if (code.some(range => tokenStart >= range.start && tokenStart < range.end)) return value;
  return value.slice(0, match.index) + match[2]!;
}

function parseHomeNotebookText(input: string, options: { final?: boolean; answerOnly?: boolean } = {}): {
  result: { text: string; blocks: HomeNotebookBlock[]; unterminated: boolean; answerStarted?: true; remembers?: string[]; suggestion?: string; invalidSuggestion?: true; todos?: string; report?: string; silent?: true };
  answerOffset?: number;
} {
  if (!hasPrivateTag(input) && !hasTrailingControlToken(input) && (options.final || !partialPrefix.test(input))) {
    return { result: { text: options.answerOnly ? '' : input, blocks: [], unterminated: false } };
  }
  // A leading marker cannot be inside Markdown code. Most live chunks contain
  // only public prose after it, so no Markdown parse is needed before a tail.
  if (input.startsWith(answerMarker)) {
    const lineEnd = answerLineEnd.exec(input.slice(answerMarker.length));
    if (lineEnd) {
      const answerOffset = answerMarker.length + lineEnd[0].length;
      const text = input.slice(answerOffset);
      if (!hasPrivateTag(text) && !hasTrailingControlToken(text) && (options.final || !partialPrefix.test(text))) {
        return { result: { text, blocks: [], unterminated: false, answerStarted: true }, answerOffset };
      }
    }
  }
  const candidates: Candidate[] = [], code: { start: number; end: number }[] = [];
  // Use the same Markdown grammar as link formatting. Only actual code spans
  // and fences protect a tag; unmatched or escaped backticks are plain text.
  const visit = (node: { type: string; position?: { start: { offset?: number }; end: { offset?: number } }; children?: readonly unknown[] }) => {
    if ((node.type === 'code' || node.type === 'inlineCode') && node.position?.start.offset !== undefined && node.position.end.offset !== undefined)
      code.push({ start: node.position.start.offset, end: node.position.end.offset });
    for (const child of node.children ?? []) visit(child as typeof node);
  };
  visit(fromMarkdown(input));
  let index = 0, answerStart: number | undefined;
  while (index < input.length) {
    const at = input.indexOf('<', index);
    if (at < 0) break;
    index = at + 1;
    if (code.some(range => at >= range.start && at < range.end)) continue;
    const lineStart = at === 0 || input[at - 1] === '\n';
    if (!lineStart && !(candidates.length > 0 && ignorableGap(input.slice(candidates.at(-1)!.end, at)))) continue;
    const rest = input.slice(at);
    if (lineStart && !candidates.length && rest.startsWith(answerMarker)) {
      const lineEnd = answerLineEnd.exec(rest.slice(answerMarker.length));
      if (lineEnd) {
        if (answerStart !== undefined && !options.final && !lineEnd[0].includes('\n')) {
          candidates.push({ start: at, end: input.length, incomplete: true });
          break;
        }
        answerStart = at + answerMarker.length + lineEnd[0].length;
        index = answerStart; continue;
      }
    }
    const silentMatch = selfClosingSilent.exec(rest);
    if (silentMatch) {
      const end = at + silentMatch[0].length;
      candidates.push({ start: at, end, opener: true, silent: true });
      index = end; continue;
    }
    const form = forms.find(value => rest.startsWith(value.open));
    if (form) {
      const bodyStart = at + form.open.length, close = input.indexOf(form.close, bodyStart);
      if (close < 0) {
        candidates.push({ start: at, end: input.length, incomplete: true, opener: true,
          ...(form.kind === 'silent' ? { silent: true as const } : {}) });
        break;
      }
      const body = input.slice(bodyStart, close), end = close + form.close.length;
      candidates.push({ start: at, end, opener: true, ...(form.kind === 'silent' ? { silent: true as const }
        : form.kind === 'remember' ? { remember: body.trim() }
        : form.kind === 'suggestion' ? { suggestion: body.trim() }
        : form.kind === 'report' ? { report: body.trim() }
        : form.kind === 'todos' ? { todos: body.trim() }
        : { block: form.kind === 'replace' ? { kind: 'replace', markdown: body } : edit(body) }) });
      index = end; continue;
    }
    if (forms.some(value => value.open.startsWith(rest)) || '<worka:silent/>'.startsWith(rest) || /^<worka:silent\s*\/?$/.test(rest)
      || '<silent/>'.startsWith(rest) || /^<silent\s*\/?$/.test(rest)
      || (lineStart && !candidates.length && answerMarker.startsWith(rest))) {
      candidates.push({ start: at, end: input.length, incomplete: true }); break;
    }
  }
  // Display uses one cut at the first complete line-start opener. The host
  // applies only complete trailing blocks, so malformed tails never mutate state.
  const cut = candidates.find(candidate => candidate.opener || (!options.final && candidate.incomplete));
  const silenced = candidates.some(candidate => candidate.silent === true);
  const rawSliceStart = answerStart ?? 0;
  const text = silenced || (options.answerOnly && answerStart === undefined)
    ? ''
    : stripUnprotectedTrailingControlTokens(input.slice(rawSliceStart, cut?.start), rawSliceStart, code);
  let start = candidates.length, tail = input.length;
  while (start > 0) {
    const candidate = candidates[start - 1]!;
    if (!ignorableGap(input.slice(candidate.end, tail))) break;
    tail = candidate.start; start--;
  }
  const suffix = candidates.slice(start), incomplete = suffix.some(candidate => candidate.incomplete);
  const silent = !incomplete && suffix.some(candidate => candidate.silent === true);
  const suggestions = silent ? [] : suffix.flatMap(candidate => candidate.suggestion === undefined ? [] : [candidate.suggestion]);
  const validSuggestion = !incomplete && suggestions.length === 1 && validNextStepCommand(suggestions[0]) ? suggestions[0] : undefined;
  const remembers = incomplete ? [] : suffix.flatMap(candidate => candidate.remember ? [candidate.remember] : []);
  const todosBlocks = suffix.flatMap(candidate => candidate.todos === undefined ? [] : [candidate.todos]);
  const reports = suffix.filter(candidate => candidate.report !== undefined);
  const answerOffset = answerStart !== undefined && !silenced ? answerStart : undefined;
  return {
    result: {
      text, blocks: incomplete ? [] : suffix.flatMap(candidate => candidate.block ? [candidate.block] : []), unterminated: incomplete,
      ...(answerOffset !== undefined ? { answerStarted: true as const } : {}),
      ...(remembers.length > 0 ? { remembers } : {}),
      ...(!incomplete && reports.length === 1 ? { report: reports[0]!.report } : {}),
      ...(silent ? { silent: true as const } : {}),
      ...(validSuggestion ? { suggestion: validSuggestion } : suggestions.length > 0 ? { invalidSuggestion: true as const } : {}),
      ...(!incomplete && todosBlocks.length > 0 ? { todos: todosBlocks.at(-1)! } : {}),
    },
    ...(answerOffset !== undefined ? { answerOffset } : {}),
  };
}

export function projectHomeNotebookText(input: string, options: { final?: boolean; answerOnly?: boolean } = {}) {
  return parseHomeNotebookText(input, options).result;
}

export const hideHomeNotebook = (text: string, final = false): string => projectHomeNotebookText(text, { final }).text;

/** Character offset immediately after the active `<worka:answer>` line, if any. */
export function homeAnswerStartOffset(input: string, final = false): number | undefined {
  return input.includes(answerMarker) ? parseHomeNotebookText(input, { final }).answerOffset : undefined;
}

/** A marked answer may stream before the turn has a completed final identity. */
export function hasHomeAnswerStart(input: string): boolean {
  return homeAnswerStartOffset(input) !== undefined;
}

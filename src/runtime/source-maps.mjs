import { createRequire } from 'node:module';
let acorn;
export const SOURCE_MAP_TEXT = /\.(?:[cm]?js|jsx|ts|tsx|mts|cts|json|css|html|md|txt|ya?ml|svg)$/i;

/** Shared publication/release parser; never strip marker strings or regular expressions. */
export function mapComments(source, path) {
  if (!source.includes('sourceMappingURL')) return [];
  if (/\.html?$/i.test(path)) {
    const spans = [];
    for (const script of source.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script\s*>/gi)) {
      const offset = script.index + script[0].indexOf('>') + 1;
      spans.push(...mapComments(script[1], path + '.js').map(([start, end]) => [start + offset, end + offset]));
    }
    for (const style of source.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi)) {
      const offset = style.index + style[0].indexOf('>') + 1;
      spans.push(...mapComments(style[1], path + '.css').map(([start, end]) => [start + offset, end + offset]));
    }
    return spans.sort(([a], [b]) => a - b);
  }
  if (/\.(?:[cm]?js|jsx|ts|tsx|mts|cts)$/i.test(path)) {
    // The pinned parser handles
    // regex literals and template substitutions that a quote-only lexer cannot.
    acorn ??= createRequire(import.meta.url)('acorn');
    const spans = [];
    try {
      const tokens = acorn.tokenizer(source, { ecmaVersion: 'latest', allowHashBang: true, onComment: (_block, text, start, end) => {
        if (/^[#@]\s*sourceMappingURL\s*=/.test(text)) spans.push([start, end]);
      } });
      while (tokens.getToken().type.label !== 'eof') {}
    } catch (error) { throw new Error(`Cannot safely inspect source-map directives in ${path}: ${error.message}`); }
    return spans;
  }
  const spans = []; let quote = '', escaped = false;
  for (let i = 0; i < source.length; i++) {
    const ch = source[i], next = source[i + 1];
    if (quote) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
    if (ch !== '/' || next !== '/' && next !== '*') continue;
    const end = next === '/' ? (() => { const n = source.indexOf('\n', i + 2); return n < 0 ? source.length : n; })()
      : (() => { const n = source.indexOf('*/', i + 2); return n < 0 ? source.length : n + 2; })();
    if (/^[#@]\s*sourceMappingURL\s*=/.test(source.slice(i + 2, end))) spans.push([i, end]);
    i = end - 1;
  }
  return spans;
}

export function stripSourceMapComments(source, path) {
  let clean = source;
  for (const [start, end] of mapComments(source, path).reverse()) clean = clean.slice(0, start) + clean.slice(end);
  return clean;
}

/** Remove compiler module labels that expose the builder's home directory. */
export function stripCompilerPathComments(source, path) {
  if (!/\.(?:[cm]?js|jsx|ts|tsx|mts|cts)$/i.test(path) || !/(?:Users|home)\//.test(source)) return source;
  acorn ??= createRequire(import.meta.url)('acorn');
  const spans = [];
  const tokens = acorn.tokenizer(source, { ecmaVersion: 'latest', allowHashBang: true, onComment: (block, text, start, end) => {
    if (!block && /^(?:\.\.\/)*(?:\/)?(?:Users|home)\/[^/]+\/.+\.(?:[cm]?[jt]sx?)$/.test(text.trim())) spans.push([start, end]);
  } });
  while (tokens.getToken().type.label !== 'eof') {}
  let clean = source;
  for (const [start, end] of spans.reverse()) clean = clean.slice(0, start) + clean.slice(start, end).replace(/[^\r\n]/g, ' ') + clean.slice(end);
  return clean;
}

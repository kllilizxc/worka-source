/**
 * Design language check for host CSS and authored UI copy (design/language.md).
 *
 * Host stylesheets reference tokens for type, weight, radius, colour, shadow,
 * blur, layers and motion; raw values live only in tokens.css and layers.css.
 * A declaration that must keep a raw value (an alpha-only mask, a brand mark)
 * carries `design-allow: <reason>` in a comment on the same line.
 *
 * Usage: bun scripts/check-design.ts [files...]
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { parse } from 'acorn';

const root = resolve(import.meta.dir, '..');
const exempt = new Set(['src/web/generated.css', 'src/web/styles/tokens.css', 'src/web/styles/layers.css', 'sdk/runtime/src/design-tokens.css']);

const COLOR = /#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?|oklch|oklab|lab|lch)\(|\b(?:white|black|red|green|blue|gray|grey|orange|yellow|purple)\b/i;
const WEIGHTS = new Set(['400', '500', '600', '650']);
const RADIUS_TOKEN = /^(?:0|50%|inherit|var\(--ui-radius-[a-z]+\)|calc\(var\(--ui-tile-size\) \* \.3\))$/;
const SHADOW_TOKEN = /^(?:none|inherit|var\(--shadow(?:-[a-z-]+)?\)|var\(--ui-(?:ring|card|field|shadow)-[a-z-]+\))$/;
const BLUR_TOKEN = /^(?:none|var\(--ui-[a-z-]+\))$/;

export interface Violation { file: string; line: number; rule: string; text: string }

/** Split a top-level comma list, ignoring commas inside parentheses. */
function splitTop(value: string, separator: string): string[] {
  const parts: string[] = [];
  let depth = 0, start = 0;
  for (let i = 0; i < value.length; i++) {
    const c = value[i];
    if (c === '(') depth++;
    else if (c === ')') depth--;
    else if (depth === 0 && value.startsWith(separator, i)) { parts.push(value.slice(start, i)); start = i + separator.length; }
  }
  parts.push(value.slice(start));
  return parts.map(part => part.trim()).filter(Boolean);
}

export function checkCss(file: string, source: string): Violation[] {
  const lines = source.split('\n');
  // Blank comments but keep offsets so line numbers stay exact.
  const text = source.replace(/\/\*[\s\S]*?\*\//g, comment => comment.replace(/[^\n]/g, ' '));
  const violations: Violation[] = [];
  for (const match of text.matchAll(/--wb-[\w-]+|(?:\.|@)heroui[\w/-]*/g))
    violations.push({ file, line: text.slice(0, match.index).split('\n').length, rule: 'retired theme/component vocabulary', text: match[0] });
  const declaration = /(?<=[{;\s])(-{0,2}[a-zA-Z][\w-]*)\s*:\s*([^;{}]*?)\s*(?=[;}])/g;
  for (const match of text.matchAll(declaration)) {
    const [, property, rawValue] = match;
    const value = rawValue.replace(/\s*!important$/, '').replace(/\s+/g, ' ').trim();
    const line = text.slice(0, match.index).split('\n').length;
    const endLine = line + rawValue.split('\n').length - 1;
    if (lines.slice(line - 1, endLine).some(l => l.includes('design-allow'))) continue;
    const report = (rule: string) => violations.push({ file, line, rule, text: `${property}: ${value}`.slice(0, 140) });
    const prop = property.toLowerCase();
    if (/mask/.test(prop)) continue; // alpha-only masks use black/transparent by definition
    if (COLOR.test(value)) report('raw colour — use a theme token (--background/--foreground/--primary) or color-mix of tokens');
    if (prop === 'font-size' && !/^(?:var\(--ui-text-[a-z]+\)|inherit|0|\d*\.?\d+em|100%)$/.test(value)) report('font-size — use a --ui-text-* role (relative em is fine inside a role)');
    if (prop === 'font' && /\d+(?:\.\d+)?px/.test(value)) report('font shorthand size — use a --ui-text-* role');
    if (prop === 'font-weight' && /^\d+$/.test(value) && !WEIGHTS.has(value)) report('font-weight — use 400, 500, 600 or 650');
    if (prop === 'border-radius' && !splitTop(value, ' ').every(part => RADIUS_TOKEN.test(part))) report('border-radius — use a --ui-radius-* step');
    if (prop === 'box-shadow' && !splitTop(value, ',').every(part => SHADOW_TOKEN.test(part))) report('box-shadow — use a theme shadow or --ui-ring-* token');
    if ((prop === 'backdrop-filter' || prop === '-webkit-backdrop-filter') && !BLUR_TOKEN.test(value)) report('backdrop-filter — use --ui-material-blur, --ui-island-blur or --ui-scrim-filter');
    if (prop === 'z-index' && /^\d+$/.test(value) && Number(value) > 20) report('z-index — use a layers.css variable above 20');
    if (prop === 'transition' && /(^|,\s*)all\b/.test(value)) report('transition: all — list the properties that change');
    if (prop === 'text-transform' && value === 'uppercase') report('uppercase labels — the language has no uppercase eyebrows');
  }
  return violations;
}

/** Inspect literal CSS embedded in UI modules as well as standalone stylesheets. */
export function checkEmbeddedCss(file: string, source: string): Violation[] {
  const violations: Violation[] = [];
  for (const match of source.matchAll(/`([^`]*)`/gs)) {
    const css = match[1]!;
    if (!/[.#@][\w-][^{}\n]*\{[^{}]*[a-z-]+\s*:/i.test(css)) continue;
    const precedingLines = source.slice(0, match.index! + 1).split('\n').length - 1;
    violations.push(...checkCss(file, css).map(v => ({ ...v, line: v.line + precedingLines })));
  }
  return violations;
}

/** Only authored display sinks, not user data, host/model logs or Chinese catalog keys.
 * Bun erases TypeScript/JSX; the existing Acorn parser then inspects actual expressions,
 * including conditional/template text, without treating comments as interface copy.
 */
export function checkUiCopy(file: string, source: string): Violation[] {
  if (/(?:^|\/)(?:ui-messages|locales|messages)\.[cm]?[jt]sx?$/.test(file)) return [];
  const code = new Bun.Transpiler({ loader: file.endsWith('x') ? 'tsx' : 'ts' }).transformSync(source);
  const tree = parse(code, { ecmaVersion: 'latest', sourceType: 'module' });
  const violations: Violation[] = [];
  const sinks = new Set(['notify', 'showToast', 'onToast', 'showError', 'setError', 'setComposerError']);
  const displayProps = new Set(['children', 'title', 'label', 'description', 'placeholder', 'aria-label', 'alt', 'message']);
  const translations = new Set(['ui', 'ui.rich', 'ui.known', 't', 'this.t', 'defineMessages']);
  const errorSurface = /src\/web\/(?:note-navigation|preview-access|native-shell)\.ts$/.test(file);
  const name = (node: any): string => node?.type === 'Identifier' ? node.name
    : node?.type === 'ThisExpression' ? 'this'
    : node?.type === 'MemberExpression' && !node.computed ? `${name(node.object)}.${name(node.property)}` : '';
  const report = (node: any, value: string) => {
    if (!/\p{Script=Han}/u.test(value)) return;
    const raw = code.slice(node.start, node.end);
    const offset = source.indexOf(raw) >= 0 ? source.indexOf(raw) : source.indexOf(value.trim());
    violations.push({ file, line: offset < 0 ? 1 : source.slice(0, offset).split('\n').length,
      rule: 'untranslated interface copy — use the existing locale helper', text: value.trim().slice(0, 140) });
  };
  const visit = (node: any, display = false) => {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'CallExpression' || node.type === 'NewExpression') {
      const callee = name(node.callee);
      if (translations.has(callee)) return;
      const jsx = /^jsx(?:DEV)?_/.test(callee);
      if (jsx) {
        // JSX callbacks/content passed as data are not rendered strings.
        for (const property of node.arguments[1]?.properties ?? []) {
          if (displayProps.has(name(property.key) || property.key?.value)) visit(property.value, true);
          else visit(property.value);
        }
        return;
      }
      const sink = sinks.has(callee.split('.').at(-1)!) || errorSurface && node.type === 'NewExpression' && /Error$/.test(callee);
      for (const argument of node.arguments) visit(argument, display || sink);
      return;
    }
    if (node.type === 'ConditionalExpression') {
      visit(node.test); visit(node.consequent, display); visit(node.alternate, display); return;
    }
    if (node.type === 'BinaryExpression' && node.operator !== '+') {
      visit(node.left); visit(node.right); return;
    }
    if (display && node.type === 'Literal' && typeof node.value === 'string') report(node, node.value);
    if (display && node.type === 'TemplateElement') report(node, node.value.cooked ?? node.value.raw);
    // A display prop can contain a callback returning UI. Ordinary event handlers
    // are visited without display=true, so their model prompts remain untouched.
    for (const [key, value] of Object.entries(node)) {
      if (['start', 'end', 'loc', 'type'].includes(key)) continue;
      if (Array.isArray(value)) for (const child of value) visit(child, display);
      else if (value && typeof value === 'object') visit(value, display);
    }
  };
  visit(tree);
  return violations;
}

function walk(dir: string, out: string[] = [], pattern = /\.css$/): string[] {
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) walk(path, out, pattern);
    else if (pattern.test(path)) out.push(path);
  }
  return out;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const files = (args.length ? args.map(file => resolve(file)) : [...['src/web', 'src/native-client', 'src/shared'].flatMap(dir => walk(resolve(root, dir), [], /\.(?:css|tsx?)$/)), ...walk(resolve(root, 'vendor/dsh-conversation/src/client'), [], /\.tsx?$/), resolve(root, 'sdk/runtime/src/design-kit.css')])
    .map(file => relative(root, file).split(sep).join('/'))
    .filter(file => !exempt.has(file))
    .sort();
  const violations = files.flatMap(file => {
    const source = readFileSync(resolve(root, file), 'utf8');
    return file.endsWith('.css') ? checkCss(file, source) : [...checkUiCopy(file, source), ...checkEmbeddedCss(file, source)];
  });
  for (const v of violations) console.log(`${v.file}:${v.line}  ${v.rule}\n    ${v.text}`);
  if (violations.length) {
    console.error(`\n${violations.length} design language violation(s) in ${new Set(violations.map(v => v.file)).size} file(s). See design/language.md.`);
    process.exit(1);
  }
  console.log(`Design language check passed (${files.length} stylesheets and UI modules).`);
}

import { parse } from 'acorn';
import type { Node } from 'acorn';
import { NATIVE_EMBEDDED_EXCLUDED_ENTRIES, NATIVE_REQUIRED_ENTRIES } from '../src/native-client-package.ts';

type Ast = Node & { [key: string]: unknown };
function visit(node: Ast, inspect: (node: Ast) => void): void {
  inspect(node);
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) {
      for (const item of value) if (item && typeof item === 'object' && typeof item.type === 'string') visit(item as Ast, inspect);
    } else if (value && typeof value === 'object' && typeof (value as Ast).type === 'string') visit(value as Ast, inspect);
  }
}
function property(node: Ast | undefined, name: string): boolean {
  if (node?.type !== 'MemberExpression' || node.computed) return false;
  return (node.property as Ast | undefined)?.name === name;
}

/** Adapt only the pinned shell's two boot-policy seams, never minified identifier names. */
export function patchNativeBootPolicy(source: string): { source: string; patched: boolean } {
  if (!source.includes('web boot:') || !source.includes('did not activate')) return { source, patched: false };
  const tree = parse(source, { ecmaVersion: 'latest', sourceType: 'module' }) as unknown as Ast;
  const audits: Ast[] = [], starts: Ast[] = [];
  visit(tree, node => {
    if (node.type === 'FunctionDeclaration') {
      const params = node.params as Ast[];
      const body = node.body as Ast;
      if (params.length !== 2 || params.some(param => param.type !== 'Identifier')) return;
      let marker = false, imports = false, entries = false;
      visit(body, child => {
        if (child.type === 'Literal' && typeof child.value === 'string' && child.value.includes('did not activate')) marker = true;
        if (child.type === 'TemplateElement' && String((child.value as { cooked?: string })?.cooked).includes('did not activate')) marker = true;
        if (property(child, 'importError')) imports = true;
        if (property(child, 'entries') && property(child.object as Ast, 'loader')) entries = true;
      });
      if (marker && imports && entries) audits.push(node);
    }
    if (node.type === 'CallExpression') {
      const callee = node.callee as Ast;
      if (property(callee, 'start') && property(callee.object as Ast, 'entries')
        && property((callee.object as Ast).object as Ast, 'modules')) starts.push(node);
    }
  });
  if (audits.length !== 1 || starts.length !== 1) throw new Error('Pinned native boot policy seams were not found exactly once');
  const audit = audits[0]!, start = starts[0]!;
  const args = start.arguments as Ast[];
  if (args.length !== 2) throw new Error('Pinned native entry startup signature changed');
  const modules = String((audit.params as Ast[])[1]!.name);
  // Parent query inheritance makes /workbench/?worka-basic=1 apply to its native frame.
  const basicMode = `(()=>{try{return new URLSearchParams(location.search).get('worka-basic')==='1'||(window.parent!==window&&window.parent.location.origin===location.origin&&new URLSearchParams(window.parent.location.search).get('worka-basic')==='1')}catch{return false}})()`;
  const embeddedConversation = `(()=>{try{return window.parent!==window&&!/^worka-native:[A-Za-z0-9._-]{1,128}\\|(?:en|zh)\\|1(?::[a-z0-9][a-z0-9-]{0,63})?$/.test(window.name||'')&&!new URLSearchParams(location.search).has('worka-model-settings')}catch{return false}})()`;
  const policy = `{required:${JSON.stringify(NATIVE_REQUIRED_ENTRIES)},basicMode:${basicMode},excluded:${embeddedConversation}?${JSON.stringify(NATIVE_EMBEDDED_EXCLUDED_ENTRIES)}:undefined}`;
  const call = source.slice(start.start, start.end - 1) + `,${policy})`;
  const notify = `try{globalThis.__workaBootStatus?.failed(error)}catch{}`;
  const replacements = [
    { start: start.start, end: start.end, text: `${call}.catch(error=>{${notify};throw error})` },
    { start: (audit.body as Ast).start, end: (audit.body as Ast).end,
      text: `{try{${modules}.entries.assertReady();try{globalThis.__workaBootStatus?.ready()}catch{}}catch(error){${notify};throw error}}` },
  ].sort((a, b) => b.start - a.start);
  for (const replacement of replacements) source = source.slice(0, replacement.start) + replacement.text + source.slice(replacement.end);
  // Reparse the exact output; a malformed adaptation must never be packaged.
  parse(source, { ecmaVersion: 'latest', sourceType: 'module' });
  return { source, patched: true };
}

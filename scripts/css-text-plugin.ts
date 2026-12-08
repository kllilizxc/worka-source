import { readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { BunPlugin } from 'bun';

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, '');
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Bun's HTML/CSS bundler shares one module graph entry per `.css` file path: if
 * another module imports the same stylesheet normally, `import css from './x.css'
 * with { type: 'text' }` resolves to `{}` unless routed to a distinct namespace.
 */
export function cssTextAttributePlugin(): BunPlugin {
  const sources = new Map<string, string>();
  const readSource = (file: string) => {
    let cached = sources.get(file);
    if (cached === undefined) {
      cached = stripComments(readFileSync(file, 'utf8'));
      sources.set(file, cached);
    }
    return cached;
  };
  return {
    name: 'worka-css-text-attribute',
    setup(build) {
      build.onResolve({ filter: /\.css$/ }, args => {
        if (!args.importer || !/\.[cm]?[jt]sx?$/.test(args.importer)) return;
        const source = readSource(args.importer);
        const escaped = escapeRegExp(args.path);
        const textImport = new RegExp(`\\bfrom\\s*["']${escaped}["']\\s+(?:with|assert)\\s*\\{\\s*type\\s*:\\s*["']text["']\\s*\\}`);
        if (!textImport.test(source)) return;
        const plainImport = new RegExp(`\\bimport\\s*["']${escaped}["']|\\bfrom\\s*["']${escaped}["'](?!\\s+(?:with|assert)\\b)`);
        if (plainImport.test(source)) {
          throw new Error(`${args.importer} imports ${args.path} both as a stylesheet and with { type: 'text' }`);
        }
        return { path: `${Bun.resolveSync(args.path, dirname(args.importer))}.txt`, namespace: 'worka-css-text' };
      });
      build.onLoad({ filter: /.*/, namespace: 'worka-css-text' }, async args => ({
        contents: `export default ${JSON.stringify(await Bun.file(args.path.slice(0, -4)).text())};\n`,
        loader: 'js',
      }));
    },
  };
}

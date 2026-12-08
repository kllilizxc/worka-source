import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { cp, mkdir, readFile, readdir } from 'node:fs/promises';
import { promisify } from 'node:util';
import { brotliCompress, constants } from 'node:zlib';
import { buildNativeComponent } from './build-native-component';
import { stripSourceMapReference } from './protect-javascript';
import { buildNativeClient } from './build-native-client';
import { patchNativeBootPolicy } from './native-boot-policy';
import { buildNativeQuestions } from './build-native-questions';

const compressBrotli = promisify(brotliCompress);

export const nativeUiComponents = ['client-modules', 'renderer', 'model-selection', 'user-questions'] as const;

/** Release assets omit every map, including inline and remote debug references. */
export async function normalizeSourceMapReference(_file: string, source: string): Promise<string> {
  return stripSourceMapReference(source);
}

/** Add an optional owner-rendered link at the shared Markdown anchor boundary.
 * The pinned frontend is minified; fail closed if its contract changes. */
export function patchMarkdownLinkRenderer(source: string): { source: string; patched: boolean } {
  // Keep the upstream delegate hook unconditional, including when a streaming
  // link changes from an ordinary URL to an internal object (or back).
  const pattern = /function ([\w$]+)\(\{href:([\w$]+),glyph:([\w$]+),children:([\w$]+)\}\)\{const\{openExternalLink:[^;]+;(?=return)/g;
  const matches = [...source.matchAll(pattern)];
  if (!matches.length) return { source, patched: false };
  if (matches.length !== 1) throw new Error('Ambiguous native Markdown link renderer');
  const match = matches[0]!;
  const insertion = `const __workaLink=globalThis.__workaMarkdownLink?.(${match[2]},${match[4]},${match[3]});if(__workaLink!==undefined)return __workaLink;`;
  const at = match.index! + match[0].length;
  return { source: source.slice(0, at) + insertion + source.slice(at), patched: true };
}

/** Package consistent DSH assets under a URL derived from the complete normalized contents. */
export async function buildNativeUiAssets(root: string, output: string, development = false) {
  const brotliQuality = development ? 6 : constants.BROTLI_MAX_QUALITY;
  const require = createRequire(resolve(root, 'package.json'));
  const dsh = createRequire(require.resolve('@deepseek-ai/dsh/package.json'));
  const frontend = dirname(dsh.resolve('@deepseek-ai/dsh-web-frontend/package.json'));
  const manifest = JSON.parse(await readFile(resolve(frontend, 'package.json'), 'utf8'));
  if (manifest.version !== '0.2.1-rc.5') throw new Error(`Unsupported native frontend version: ${manifest.version}`);
  const assets = resolve(frontend, 'dist/assets');
  const files = (await readdir(assets, { recursive: true, withFileTypes: true }))
    .filter(entry => entry.isFile() && !entry.name.endsWith('.map')).map(entry => resolve(entry.parentPath, entry.name)).sort();
  const contents: { name: string; body: Buffer }[] = [];
  const hash = createHash('sha256');
  let markdownPatched = 0, bootPatched = 0;
  const status = await Bun.build({ entrypoints: [resolve(root, 'src/native-client/boot-status-entry.ts')],
    target: 'browser', format: 'iife', minify: true, sourcemap: 'none' });
  if (!status.success) throw new AggregateError(status.logs, 'Native boot status build failed');
  const statusPrelude = await status.outputs[0]!.text();
  for (const file of files) {
    let body = await readFile(file);
    if (/\.(?:js|css)$/.test(file)) {
      let source = await normalizeSourceMapReference(file, body.toString());
      if (file.endsWith('.js')) {
        const result = patchMarkdownLinkRenderer(source); source = result.source; if (result.patched) markdownPatched++;
        const boot = patchNativeBootPolicy(source); source = boot.source;
        if (boot.patched) { bootPatched++; source = statusPrelude + ';\n' + source; }
      }
      body = Buffer.from(source);
    }
    const name = file.slice(assets.length + 1).replaceAll('\\', '/');
    hash.update(name).update('\0').update(body).update('\0');
    contents.push({ name, body });
  }
  if (bootPatched !== 1) throw new Error('Pinned native boot policy was not found exactly once');
  if (markdownPatched !== 1) throw new Error('Pinned native Markdown link renderer was not found exactly once');
  const revision = hash.digest('hex').slice(0, 20);
  const directory = resolve(output, 'web/native-dsh', revision, 'assets');
  await Promise.all(contents.map(async ({ name, body }) => {
    const dest = resolve(directory, name);
    await Bun.write(dest, body);
    if (/\.(?:js|css|svg|json)$/i.test(name) && body.length >= 1024) {
      const br = await compressBrotli(body, { params: { [constants.BROTLI_PARAM_QUALITY]: brotliQuality } });
      if (br.length < body.length) await Bun.write(`${dest}.br`, br);
    }
  }));
  await mkdir(resolve(output, 'native-ui'), { recursive: true });
  await cp(resolve(frontend, 'LICENSE'), resolve(output, 'native-ui/frontend.LICENSE'));
  await Bun.write(resolve(output, 'native-ui/assets.json'), JSON.stringify({
    prefix: `/worka-native-dsh/${revision}/assets/`, directory: `./web/native-dsh/${revision}/assets/`, files: contents.map(file => file.name),
  }) + '\n');
}

/** Build canonical native packages through the same client contract as conversation. */
export async function buildNativeUi(root: string, output: string, development = false) {
  await buildNativeClient(root, output);
  for (const component of nativeUiComponents) {
    const id = component === 'client-modules' ? '@deepseek-ai/dsh-client-modules' : `@deepseek-ai/dsh-client-ui-${component}`;
    const destination = resolve(output, `native-${component}`);
    if (component === 'user-questions') {
      const require = createRequire(resolve(root, 'package.json'));
      const web = createRequire(createRequire(require.resolve('@deepseek-ai/dsh/package.json')).resolve('@deepseek-ai/dsh-web-app/package.json'));
      await buildNativeQuestions(dirname(web.resolve(`${id}/package.json`)), destination);
    } else await buildNativeComponent(resolve(root, `vendor/dsh-${component}`), destination, id);
    await Bun.write(resolve(destination, 'entries.json'), JSON.stringify([
      { id: `worka-native-${component}-module`, name: './lib/index.js' },
    ], null, 2) + '\n');
  }
  await buildNativeUiAssets(root, output, development);
  await Bun.write(resolve(output, 'native-ui/entries.json'), JSON.stringify([...nativeUiComponents, 'bridge', 'steering'].map(component => ({
    id: `worka-native-${component}`, name: '@deepseek-ai/cordis-plugin-include', config: { path: `../native-${component}/entries.json` },
  })), null, 2) + '\n');
  const loader = await Bun.build({ entrypoints: [resolve(root, 'src/native-ui-loader.ts')], target: 'node', minify: true, sourcemap: 'none', packages: 'external', outdir: output });
  if (!loader.success) throw new AggregateError(loader.logs, 'Native UI loader build failed');
}

if (import.meta.main) {
  const development = process.env.WORKA_CLEAN_BUILD !== '1' && !process.env.WORKA_APP_EDITION;
  await buildNativeUi(resolve(import.meta.dir, '..'), resolve(process.env.WORKA_BUILD_OUTPUT ?? 'dist'), development);
}

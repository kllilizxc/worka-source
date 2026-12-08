import { dirname, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { cp, readFile } from 'node:fs/promises';
import { buildNativeComponent } from './build-native-component';
import { buildNativeLocale } from './build-native-locale';

/** Build the pinned native component as its own package, preserving the host's module-table identity. */
export async function buildConversationExtension(root: string, output: string) {
  await buildNativeLocale(root, output);
  for (const component of ['conversation', 'layout', 'tool', 'reference']) {
    const id = `@deepseek-ai/dsh-client-ui-${component}`;
    const source = resolve(root, `vendor/dsh-${component}`);
    const destination = resolve(output, `native-${component}`);
    if (component === 'reference') {
      const require = createRequire(resolve(root, 'package.json'));
      const web = createRequire(createRequire(require.resolve('@deepseek-ai/dsh/package.json')).resolve('@deepseek-ai/dsh-web-app/package.json'));
      const official = dirname(web.resolve(`${id}/package.json`));
      const receipt = JSON.parse(await readFile(resolve(source, 'upstream-receipt.json'), 'utf8'));
      for (const [path, expected] of Object.entries(receipt.distribution.files)) {
        if (createHash('sha256').update(await readFile(resolve(official, path))).digest('hex') !== expected) throw new Error(`Installed reference picker differs from receipt: ${path}`);
      }
    }
    await buildNativeComponent(source, destination, id);
    if (component === 'reference') for (const name of ['README.md', 'upstream-receipt.json']) await cp(resolve(source, name), resolve(destination, name));
  }
  await Bun.write(resolve(output, 'native-reference/entries.json'), JSON.stringify([
    { id: 'worka-native-reference-module', name: './lib/index.js' },
  ], null, 2) + '\n');
  const loader = await Bun.build({ entrypoints: [resolve(root, 'src/native-conversation-loader.ts')], target: 'node', minify: true, sourcemap: 'none', packages: 'external', outdir: output });
  if (!loader.success) throw new AggregateError(loader.logs, 'Native conversation loader build failed');
  await Bun.write(resolve(output, 'native-conversation/entries.json'), JSON.stringify([
    { id: 'worka-native-locale', name: '@deepseek-ai/cordis-plugin-include', config: { path: '../native-locale/entries.json' } },
    { id: 'worka-native-tool', name: '@deepseek-ai/cordis-plugin-include', config: { path: '../native-tool/entries.json' } },
    { id: 'worka-native-layout', name: '@deepseek-ai/cordis-plugin-include', config: { path: '../native-layout/entries.json' } },
    { id: 'worka-native-reference', name: '@deepseek-ai/cordis-plugin-include', config: { path: '../native-reference/entries.json' } },
    { id: 'worka-native-conversation-module', name: './lib/index.js' },
  ], null, 2) + '\n');
  await Bun.write(resolve(output, 'native-tool/entries.json'), JSON.stringify([
    { id: 'worka-native-tool-module', name: './lib/index.js' },
  ], null, 2) + '\n');
  await Bun.write(resolve(output, 'native-layout/entries.json'), JSON.stringify([
    { id: 'worka-native-layout-module', name: './lib/index.js' },
  ], null, 2) + '\n');
}
if (import.meta.main) await buildConversationExtension(resolve(import.meta.dir, '..'), resolve(process.env.WORKA_BUILD_OUTPUT ?? 'dist'));

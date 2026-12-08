import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { cp, mkdir, readFile, readdir, rm } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

/** Compile the reviewed provider without duplicating host service identities. */
export async function buildFileReferenceExtension(root: string, output: string) {
  const source = resolve(root, 'vendor/dsh-file-reference-local');
  const destination = resolve(output, 'native-file-reference');
  const require = createRequire(resolve(root, 'package.json'));
  const dsh = createRequire(require.resolve('@deepseek-ai/dsh/package.json'));
  const web = createRequire(dsh.resolve('@deepseek-ai/dsh-web-app/package.json'));
  const official = dirname(web.resolve('@deepseek-ai/dsh-file-reference-local/package.json'));
  const manifest = JSON.parse(await readFile(resolve(official, 'package.json'), 'utf8'));
  const receipt = JSON.parse(await readFile(resolve(source, 'upstream-receipt.json'), 'utf8'));
  if (manifest.name !== receipt.package.name || manifest.version !== (receipt.distribution.packageVersion ?? receipt.package.version)) throw new Error('File reference provider requires its pinned official package');
  for (const [path, expected] of Object.entries(receipt.distribution.files)) {
    const digest = createHash('sha256').update(await readFile(resolve(official, path))).digest('hex');
    if (digest !== expected) throw new Error(`Installed file reference provider differs from receipt: ${path}`);
  }
  await rm(destination, { recursive: true, force: true });
  await mkdir(resolve(destination, 'lib/types'), { recursive: true });
  const declarationRoot = resolve(destination, 'declarations');
  const declarations = Bun.spawn([process.execPath, resolve(root, 'node_modules/typescript/bin/tsc'), '-p', 'tsconfig.file-reference-extension.json', '--outDir', declarationRoot], { cwd: root, stdout: 'inherit', stderr: 'inherit' });
  if (await declarations.exited !== 0) throw new Error('File reference declarations failed');
  await cp(resolve(declarationRoot, 'dsh-file-reference-local/src'), resolve(destination, 'lib/types'), { recursive: true });
  await cp(resolve(declarationRoot, 'dsh-session-controller/src/file-reference-lifetime.d.ts'), resolve(destination, 'lib/types/file-reference-lifetime.d.ts'));
  for (const name of await readdir(resolve(destination, 'lib/types'))) {
    if (!name.endsWith('.d.ts')) continue;
    const file = resolve(destination, 'lib/types', name);
    await Bun.write(file, (await readFile(file, 'utf8')).replaceAll('../../dsh-session-controller/src/file-reference-lifetime.ts', './file-reference-lifetime.js'));
  }
  await rm(declarationRoot, { recursive: true, force: true });
  const host = await Bun.build({ entrypoints: [resolve(source, 'src/index.ts')], target: 'node', minify: true, sourcemap: 'none', packages: 'external', outdir: resolve(destination, 'lib') });
  if (!host.success) throw new AggregateError(host.logs, 'Finite local file reference build failed');
  const search = await Bun.build({ entrypoints: [resolve(source, 'src/search.ts')], target: 'node', minify: true, sourcemap: 'none', packages: 'external', outdir: resolve(destination, 'lib/types') });
  if (!search.success) throw new AggregateError(search.logs, 'Finite file search build failed');
  const loader = await Bun.build({ entrypoints: [resolve(root, 'src/native-file-reference-loader.ts')], target: 'node', minify: true, sourcemap: 'none', packages: 'external', outdir: output });
  if (!loader.success) throw new AggregateError(loader.logs, 'Finite file reference loader build failed');
  for (const name of ['package.json', 'LICENSE', 'README.md', 'upstream-sha256.json', 'upstream-receipt.json']) await cp(resolve(source, name), resolve(destination, name));
  await cp(resolve(source, 'upstream'), resolve(destination, 'upstream'), { recursive: true });
  await Bun.write(resolve(destination, 'entries.json'), JSON.stringify([{ id: 'worka-native-file-reference-module', name: './lib/index.js' }], null, 2) + '\n');
  const inventory: Record<string, string> = {};
  for (const entry of await readdir(resolve(source, 'src'), { withFileTypes: true })) if (entry.isFile()) {
    inventory[`src/${entry.name}`] = createHash('sha256').update(await readFile(resolve(source, 'src', entry.name))).digest('hex');
  }
  await Bun.write(resolve(destination, 'build-receipt.json'), JSON.stringify({ hostPackages: 'external', sourceSha256: inventory, lifetimeContract: 'worka.file-reference-lifetime.v1' }, null, 2) + '\n');
}
if (import.meta.main) await buildFileReferenceExtension(resolve(import.meta.dir, '..'), resolve(process.env.WORKA_BUILD_OUTPUT ?? 'dist'));

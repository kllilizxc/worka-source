import { access, copyFile, cp, mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureBundledRuntimeArchive, verifyBundledRuntime } from './runtime/verify-release.mjs';

const root = fileURLToPath(new URL('.', import.meta.url));
const outdir = fileURLToPath(new URL('./dist', import.meta.url));
const entry = fileURLToPath(new URL('./index.ts', import.meta.url));
await mkdir(outdir, { recursive: true });
const result = await Bun.build({ entrypoints: [entry], outdir, target: 'node', external: ['@realiz3r/worka/host'], sourcemap: 'none' });
if (!result.success) throw new AggregateError(result.logs, 'WeChat provider build failed');

// Build only against Worka's exported host declarations. A separately checked-out
// provider resolves that contract from its installed peer instead of this repository.
const compilerManifest = Bun.resolveSync('typescript/package.json', root);
const compiler = JSON.parse(await readFile(compilerManifest, 'utf8'));
const compositionManifest = resolve(root, '../../package.json');
let inRepository = false;
try { inRepository = JSON.parse(await readFile(compositionManifest, 'utf8')).name === '@realiz3r/worka'; }
catch { /* The standalone source package uses its installed Worka peer. */ }
const peerManifest = inRepository ? compositionManifest : Bun.resolveSync('@realiz3r/worka/package.json', root);
const peer = JSON.parse(await readFile(peerManifest, 'utf8'));
if (peer.name !== '@realiz3r/worka' || typeof peer.exports?.['./host']?.types !== 'string') throw new Error('Install the public @realiz3r/worka peer dependency before building this package');
const publicTypes = resolve(dirname(peerManifest), peer.exports['./host'].types);
try { await access(publicTypes); } catch { throw new Error('Build the Worka public host declarations before building this package independently'); }
const project = resolve(root, `.wechat-build-${process.pid}.json`);
await writeFile(project, JSON.stringify({ extends: './tsconfig.build.json', compilerOptions: { paths: { '@realiz3r/worka/host': [publicTypes] } } }));
try {
  const declarations = Bun.spawn([process.execPath, resolve(dirname(compilerManifest), compiler.bin.tsc), '--project', project], { cwd: root, stdout: 'inherit', stderr: 'inherit' });
  if (await declarations.exited !== 0) throw new Error('WeChat declaration emission failed');
} finally { await unlink(project); }

const manifest = JSON.parse(await readFile(new URL('./package.json', import.meta.url), 'utf8'));
Object.assign(manifest, {
  main: './index.js', types: './index.d.ts',
  exports: { '.': { types: './index.d.ts', default: './index.js' }, './package.json': './package.json' },
  files: ['index.js', '*.d.ts', 'runtime', 'bridge', 'README.md', 'LICENSE', 'NOTICE', 'cordis.patch.yml'],
});
delete manifest.scripts; delete manifest.devDependencies;
await writeFile(new URL('./dist/package.json', import.meta.url), JSON.stringify(manifest, null, 2) + '\n');
await Promise.all([
  ...['runtime', 'bridge'].map(name => cp(new URL(`./${name}`, import.meta.url), new URL(`./dist/${name}`, import.meta.url), { recursive: true })),
  ...['README.md', 'LICENSE', 'NOTICE', 'cordis.patch.yml'].map(name => copyFile(new URL(`./${name}`, import.meta.url), new URL(`./dist/${name}`, import.meta.url))),
]);
await ensureBundledRuntimeArchive(resolve(outdir, 'runtime'), { cacheDirectory: resolve(root, '../../.tmp/wechat-runtime-cache') });
await verifyBundledRuntime(resolve(outdir, 'runtime'));

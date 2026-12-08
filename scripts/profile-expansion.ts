/** Local-only A/B harness. No DSH host, user profile, model, or remote service is used. */
import { mkdtemp, mkdir, symlink, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { BunPlugin } from 'bun';

const root = resolve(import.meta.dir, '..');
const args = process.argv.slice(2);
const option = (name: string, fallback: string) => { const index = args.indexOf(name); return index < 0 ? fallback : args[index + 1] ?? fallback; };
if (args.includes('--help')) {
  console.log('bun scripts/profile-expansion.ts (--baseline <git-ref> | --baseline-source <snapshot>) [--port 4317] [--build-only] [--output /tmp/path]\nCandidate uses the working tree. --baseline-source requires a sibling baseline-manifest.json and verifies every source hash. Servers bind loopback only.');
  process.exit(0);
}
if (args.includes('--baseline') === args.includes('--baseline-source')) throw new Error('Pass exactly one of --baseline <commit> or --baseline-source <verified snapshot>.');
const baselineRef = option('--baseline', '');
const port = Number(option('--port', '4317'));
if (!Number.isInteger(port) || port < 1024 || port > 65534) throw new Error('Invalid port');
async function git(...argv: string[]) {
  const result = Bun.spawn(['git', ...argv], { cwd: root, stdout: 'pipe', stderr: 'pipe' });
  const output = await new Response(result.stdout).text();
  if (await result.exited) throw new Error(await new Response(result.stderr).text());
  return output.trim();
}
const out = args.includes('--output') ? resolve(option('--output', '')) : await mkdtemp(join(tmpdir(), 'worka-expansion-'));
await mkdir(out, { recursive: true });
const baselineRoot = args.includes('--baseline-source') ? resolve(option('--baseline-source', '')) : join(out, 'baseline-source');
let baselineCommit: string, baselineTree: string | undefined, baselineManifest: string | undefined;
let baselineFiles: Array<{ path: string; sha256: string; bytes: number }> = [];
if (args.includes('--baseline-source')) {
  const manifest = JSON.parse(await readFile(resolve(baselineRoot, '../baseline-manifest.json'), 'utf8'));
  if (!manifest.files?.length || !manifest.manifestSha256) throw new Error('Missing snapshot manifest');
  for (const file of manifest.files) {
    if (file.path.includes('..') || file.path.startsWith('/')) throw new Error('Invalid snapshot path');
    const contents = await readFile(join(baselineRoot, file.path));
    if (createHash('sha256').update(contents).digest('hex') !== file.sha256) throw new Error(`Baseline source changed: ${file.path}`);
  }
  baselineCommit = manifest.head;
  baselineManifest = manifest.manifestSha256;
  baselineFiles = manifest.files;
} else {
  baselineCommit = await git('rev-parse', '--verify', `${baselineRef}^{commit}`);
  baselineTree = await git('rev-parse', `${baselineCommit}^{tree}`);
  await mkdir(baselineRoot, { recursive: true });
  const archiveFile = join(out, 'baseline.tar');
  await git('archive', '--format=tar', `--output=${archiveFile}`, baselineCommit);
  const extraction = Bun.spawn(['tar', '-xf', archiveFile, '-C', baselineRoot], { stdout: 'inherit', stderr: 'inherit' });
  if (await extraction.exited) throw new Error('Baseline extraction failed');
}
await symlink(resolve(root, 'node_modules'), join(baselineRoot, 'node_modules')).catch(error => { if (error.code !== 'EEXIST') throw error; });
// Include untracked source: HEAD/diff --stat alone cannot identify this build.
const paths = (await git('ls-files', '-z', '--cached', '--others', '--exclude-standard')).split('\0').filter(Boolean).sort();
const candidateFiles = [];
for (const path of paths) {
  const data = await readFile(join(root, path)).catch(() => undefined);
  if (data) candidateFiles.push({ path, sha256: createHash('sha256').update(data).digest('hex'), bytes: data.byteLength });
}
const candidateManifest = createHash('sha256').update(JSON.stringify(candidateFiles)).digest('hex');
const before = new Map(baselineFiles.map(file => [file.path, file.sha256]));
const changedFromSnapshot = candidateFiles.filter(file => before.get(file.path) !== file.sha256);
await Bun.write(join(out, 'candidate-manifest.json'), JSON.stringify({ sha256: candidateManifest, files: candidateFiles, changedFromSnapshot }, null, 2));
const metadata = { baselineCommit, baselineTree, baselineManifest, baselineRoot, candidateManifest, candidateHead: await git('rev-parse', 'HEAD'), candidateDiff: await git('diff', '--stat'), createdAt: new Date().toISOString(), profiling: 'React production profiling renderer; same instrumentation in A/B', limitations: ['Synthetic non-virtualized native content factory; not a live DSH session', 'Synthetic note/state/run data with real NoteDetailModal/controller/NoteExpandMotion and presentation-painted handshake', 'RAF intervals and Long Tasks are proxies, not browser trace layout/paint durations', 'Use a real browser Performance trace for Layout/Paint/Scripting and a filmstrip for smoothness'] };
await Bun.write(join(out, 'metadata.json'), JSON.stringify(metadata, null, 2));
const fixtureRoot = resolve(root, 'tests/web/fixtures/expansion');
async function build(label: 'candidate' | 'baseline', source: string) {
  const destination = join(out, label);
  const plugin: BunPlugin = { name: 'expansion-selected-source', setup(build) {
    build.onResolve({ filter: /^\.\.\/\.\.\/\.\.\/\.\.\/(src|sdk|design)\// }, ({ path }) => ({ path: Bun.resolveSync(resolve(source, path.slice(12)), source) }));
    build.onResolve({ filter: /^@dsh-workbench\/runtime(?:\/internal)?$/ }, ({ path }) => ({ path: resolve(source, path.endsWith('/internal') ? 'sdk/runtime/src/internal.ts' : 'sdk/runtime/src/index.ts') }));
    build.onResolve({ filter: /^react-dom\/client$/ }, () => ({ path: Bun.resolveSync('react-dom/profiling', root) }));
    build.onLoad({ filter: /\/(NoteFrontendHost|RuntimeNoteFrame|note-expand-motion)\.tsx?$/ }, async ({ path }) => {
      let contents = await readFile(path, 'utf8');
      if (path.endsWith('/NoteFrontendHost.tsx')) contents = contents.replace(/(function NoteFrontendHost\([^\n]*\) \{)/, '$1\n(window as any).__fixtureCount?.("NoteFrontendHost");');
      if (path.endsWith('/RuntimeNoteFrame.tsx')) contents = contents.replace(/(\}\) \{\n  const rpc = useWorkbenchRpc\(\);)/, '}) {\n(window as any).__fixtureCount?.("RuntimeNoteFrame");\n  const rpc = useWorkbenchRpc();');
      if (path.endsWith('/note-expand-motion.ts')) {
        const go = /go\(open: boolean, afterClose\?: \(\) => void(?:, prepared\?: \(\) => void)?\) \{/;
        for (const expected of ['private settle() {']) {
          if (contents.split(expected).length !== 2) throw new Error(`Cannot instrument actual NoteExpandMotion in ${path}: ${expected}`);
        }
        if (!go.test(contents)) throw new Error(`Cannot instrument NoteExpandMotion.go in ${path}`);
        contents = contents.replace(go, '$&\n(window as any).__fixtureCount?.(open ? "noteMotionOpen" : "noteMotionClose");');
        contents = contents.replace('private settle() {', 'private settle() {\n(window as any).__fixtureCount?.((this.spring?.t ?? this.target) ? "noteMotionOpened" : "noteMotionClosed");');
      }
      return { contents, loader: 'tsx' };
    });
  } };
  const result = await Bun.build({ entrypoints: ['host.tsx', 'native.tsx', 'note.ts'].map(file => join(fixtureRoot, file)), outdir: destination, target: 'browser', format: 'esm', splitting: true, sourcemap: 'external', minify: true, naming: '[name].[ext]', define: { 'process.env.NODE_ENV': '"production"', __FIXTURE_LABEL__: JSON.stringify(label), __FIXTURE_METADATA__: JSON.stringify(metadata) }, plugins: [plugin] });
  if (!result.success) throw new AggregateError(result.logs, `${label} fixture build failed`);
  const html = (entry: string) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Worka expansion ${label}</title><link rel="stylesheet" href="/${entry}.css"></head><body><div id="root"></div><script type="module" src="/${entry}.js"></script></body></html>`;
  for (const entry of ['host', 'native', 'note']) await Bun.write(join(destination, `${entry}.html`), html(entry));
  await Bun.write(join(destination, 'metadata.json'), JSON.stringify({ label, ...metadata }, null, 2));
  const bundleFiles = await Array.fromAsync(new Bun.Glob('*.{js,css}').scan({ cwd: destination }));
  const bundles = await Promise.all(bundleFiles.sort().map(async path => ({ path, sha256: createHash('sha256').update(await readFile(join(destination, path))).digest('hex') })));
  await Bun.write(join(destination, 'build-manifest.json'), JSON.stringify({ label, candidateManifest, baselineManifest, bundles }, null, 2));
  return destination;
}
for (const [label, source] of [['candidate', root], ['baseline', baselineRoot]] as const) {
  const directory = await build(label, source);
  if (args.includes('--build-only')) continue;
  const currentPort = port + (label === 'baseline' ? 1 : 0);
  Bun.serve({ hostname: '127.0.0.1', port: currentPort, async fetch(request) {
    const url = new URL(request.url);
    if (!['localhost', '127.0.0.1'].includes(url.hostname)) return new Response('Loopback fixture only', { status: 403 });
    if (request.method !== 'GET') return new Response('Read-only fixture', { status: 405 });
    const path = url.pathname === '/' ? '/host.html' : url.pathname === '/workbench/native' ? '/native.html' : url.pathname.startsWith('/fixture-note/') ? '/note.html' : url.pathname;
    if (!/^\/[A-Za-z0-9_.-]+$/.test(path)) return new Response('Unknown fixture route', { status: 404 });
    const file = Bun.file(join(directory, path));
    if (!await file.exists()) return new Response('Not found', { status: 404 });
    return new Response(file, { headers: { 'Cache-Control': 'no-store', 'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'none'; frame-src http://localhost:* http://127.0.0.1:*; object-src 'none'; base-uri 'none'" } });
  } });
  console.log(`${label}: http://localhost:${currentPort}/`);
}
console.log(`Artifacts: ${out}\nBaseline: ${baselineCommit}\nBuild mode: production profiling. Synthetic content; no live services.`);

/** Consolidate Spectrum's ESM internals while retaining its CSS and package identities. */
import { cp, lstat, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';

if (Bun.version !== '1.4.4') throw new Error('Spectrum bundling requires the locked Bun 1.4.4');
const input = resolve(process.argv[2] ?? '');
const info = await lstat(input);
if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Spectrum package must be a real directory');
const root = await realpath(input);
const manifest = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'));
if (manifest.name !== '@adobe/react-spectrum' || manifest.version !== '3.47.5'
  || manifest.exports?.['.']?.import !== './dist/exports/index.mjs'
  || manifest.exports?.['./*']?.import !== './dist/exports/*.mjs' || manifest.exports?.['./_worka-css/*'])
  throw new Error('Unsupported Spectrum package; update the bundle contract for this version');

async function files(dir: string): Promise<string[]> {
  const result: string[] = [];
  for (const entry of (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    const path = resolve(dir, entry.name);
    if (entry.isSymbolicLink()) throw new Error(`Unexpected Spectrum symlink: ${path}`);
    if (entry.isDirectory()) result.push(...await files(path));
    else if (entry.isFile()) result.push(path);
  }
  return result;
}
const sourceFiles = await files(resolve(root, 'dist'));
const entries = sourceFiles.filter(path => path.startsWith(resolve(root, 'dist/exports') + sep) && path.endsWith('.mjs'));
if (entries.length !== 127) throw new Error(`Unexpected Spectrum export count: ${entries.length}`);
// Legacy JS entries still import CSS module maps by their physical .mjs paths.
// Preserve those paths even though the new import-condition graph does not use them.
const legacyReferences = new Set<string>();
for (const file of sourceFiles.filter(path => /\.(?:js|cjs)$/.test(path))) {
  const content = await readFile(file, 'utf8');
  for (const match of content.matchAll(/(?:from\s*|import\s*(?:\(\s*)?|require\s*\(\s*)["'](\.{1,2}\/[^"']+\.mjs)["']/g)) {
    const dependency = resolve(dirname(file), match[1]!);
    const rel = relative(root, dependency);
    if (!rel || rel.startsWith('..') || isAbsolute(rel) || !(await lstat(dependency)).isFile())
      throw new Error(`Invalid Spectrum legacy import: ${match[1]}`);
    legacyReferences.add(dependency);
  }
}
const scratch = await mkdtemp(resolve(dirname(root), '.worka-spectrum-'));
const next = resolve(scratch, 'package'), output = resolve(scratch, 'esm');
let safeToClean = true;
try {
  await cp(root, next, { recursive: true, verbatimSymlinks: true });
  process.chdir(root);
  const built = await Bun.build({ entrypoints: entries.map(path => './' + relative(root, path).replaceAll('\\', '/')),
    target: 'browser', format: 'esm', splitting: true, minify: true, sourcemap: 'none', outdir: output,
    naming: { entry: '[dir]/[name].mjs', chunk: 'chunks/[name]-[hash].mjs' }, plugins: [
      // React and all cross-package contexts remain shared with consumers.
      { name: 'external-packages', setup(build) {
        build.onResolve({ filter: /^[^./][^:]*$/ }, args => ({ path: args.path, external: true }));
      } },
      { name: 'preserve-spectrum-css', setup(build) {
        build.onResolve({ filter: /\.css$/ }, args => {
          const file = resolve(args.resolveDir, args.path), rel = relative(resolve(root, 'dist/private'), file).replaceAll('\\', '/');
          if (!rel || rel.startsWith('..') || isAbsolute(rel)) throw new Error(`Unexpected Spectrum stylesheet: ${file}`);
          return { path: '@adobe/react-spectrum/_worka-css/' + rel, external: true };
        });
      } },
    ] });
  if (!built.success) throw new AggregateError(built.logs, 'Spectrum ESM bundling failed');
  if (built.outputs.some(item => !item.path.endsWith('.mjs'))) throw new Error('Unexpected Spectrum bundle asset');
  for (const entry of entries) {
    const builtEntry = resolve(output, relative(root, entry));
    if (!(await lstat(builtEntry)).isFile()) throw new Error(`Missing bundled Spectrum entry: ${entry}`);
    // Bun otherwise turns an empty source module into a synthetic default export.
    if (!(await readFile(entry, 'utf8')).trim()) await writeFile(builtEntry, 'export {};\n');
  }
  if (await lstat(resolve(next, '_worka')).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error; }))
    throw new Error('Spectrum bundle path already exists');
  for (const source of sourceFiles) {
    const rel = relative(root, source).replaceAll('\\', '/');
    if (source.endsWith('.mjs') && (rel.startsWith('dist/private/') || rel.startsWith('dist/exports/')) && !legacyReferences.has(source))
      await rm(resolve(next, rel));
  }
  await cp(output, resolve(next, '_worka'), { recursive: true });
  manifest.exports['.'].import = './_worka/dist/exports/index.mjs';
  manifest.exports['./*'].import = './_worka/dist/exports/*.mjs';
  manifest.exports['./_worka-css/*'] = './dist/private/*';
  await writeFile(resolve(next, 'package.json'), JSON.stringify(manifest, null, 2) + '\n');
  process.chdir(dirname(root));
  const before = resolve(scratch, 'original');
  await rename(root, before); safeToClean = false;
  try { await rename(next, root); safeToClean = true; }
  catch (error) {
    try { await rename(before, root); safeToClean = true; }
    catch (restoreError) { throw new AggregateError([error, restoreError], `Spectrum restore failed; original retained at ${before}`); }
    throw error;
  }
  console.log(JSON.stringify({ package: '@adobe/react-spectrum', version: manifest.version, exports: entries.length, esmFiles: built.outputs.length, legacyFiles: legacyReferences.size }));
} finally { if (safeToClean) await rm(scratch, { recursive: true, force: true }); }

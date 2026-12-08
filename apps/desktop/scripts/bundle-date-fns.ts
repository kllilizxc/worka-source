/** Consolidate the locked date-fns package without changing its exported paths. */
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

interface ExportEntry { specifier: string; esm: string; cjs: string; esmKeys: string[]; cjsKeys: string[] }
const root = resolve(process.argv[2] ?? '');
const rootInfo = await lstat(root);
if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) throw new Error('date-fns package must be a real directory');
const manifest = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'));
if (manifest.name !== 'date-fns' || manifest.version !== '4.4.0' || !manifest.exports || manifest.exports['./package.json'] !== './package.json')
  throw new Error('Unsupported date-fns package; update the bundle contract for this version');
const require = createRequire(resolve(root, 'package.json'));
const entries: ExportEntry[] = [];
const seen = { esm: new Set<string>(), cjs: new Set<string>() };
function pathWithin(value: unknown, suffix: string): string {
  if (typeof value !== 'string' || !value.startsWith('./') || !value.endsWith(suffix)) throw new Error(`Invalid date-fns export: ${String(value)}`);
  const target = resolve(root, value), rel = relative(root, target);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) throw new Error(`Escaping date-fns export: ${value}`);
  return target;
}
for (const [specifier, raw] of Object.entries(manifest.exports)) {
  if (specifier === './package.json') continue;
  if (!specifier.startsWith('.') || specifier.includes('*') || !raw || typeof raw !== 'object') throw new Error(`Unsupported date-fns specifier: ${specifier}`);
  const row = raw as { import?: { default?: string; types?: string }; require?: { default?: string; types?: string } };
  const esm = pathWithin(row.import?.default, '.js'), cjs = pathWithin(row.require?.default, '.cjs');
  const esmTypes = pathWithin(row.import?.types, '.d.ts'), cjsTypes = pathWithin(row.require?.types, '.d.cts');
  for (const path of [esm, cjs, esmTypes, cjsTypes]) if (!(await lstat(path)).isFile()) throw new Error(`Missing date-fns export file: ${path}`);
  if (seen.esm.has(esm) || seen.cjs.has(cjs)) throw new Error(`Duplicate date-fns export: ${specifier}`);
  seen.esm.add(esm); seen.cjs.add(cjs);
  const esmKeys = Object.keys(await import(pathToFileURL(esm).href)).sort();
  const cjsKeys = Object.keys(require(cjs)).sort();
  for (const key of [...esmKeys, ...cjsKeys]) if (key !== 'default' && !/^[$A-Z_a-z][$\w]*$/.test(key)) throw new Error(`Unsupported date-fns export name: ${key}`);
  entries.push({ specifier, esm, cjs, esmKeys, cjsKeys });
}
if (entries.length !== 740) throw new Error(`Unexpected date-fns export count: ${entries.length}`);
const scratch = await mkdtemp(resolve(dirname(root), '.worka-date-fns-'));
const next = resolve(scratch, 'package'), split = resolve(scratch, 'split');
let safeToClean = true;
try {
  await cp(root, next, { recursive: true, verbatimSymlinks: true });
  // The copied package retains all declarations and licenses. Only executable
  // sources superseded by the new graph are removed.
  async function removeCode(dir: string) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = resolve(dir, entry.name);
      if (entry.isSymbolicLink()) throw new Error(`Unexpected date-fns symlink: ${path}`);
      if (entry.isDirectory()) await removeCode(path);
      else if (entry.isFile() && /\.(?:js|cjs|mjs)$/.test(entry.name)) await rm(path);
    }
  }
  await removeCode(next);
  // Relative entry paths make Bun's chunk references independent of the build
  // machine's absolute runtime path. Each original import condition gets its
  // own tree-shakeable ESM entry, with shared split chunks.
  process.chdir(root);
  const esm = await Bun.build({ entrypoints: entries.map(entry => './' + relative(root, entry.esm).replaceAll('\\', '/')),
    target: 'browser', format: 'esm', splitting: true, minify: true, sourcemap: 'none', outdir: split,
    naming: { entry: '[dir]/[name].mjs', chunk: 'chunks/[name]-[hash].mjs' } });
  if (!esm.success) throw new AggregateError(esm.logs, 'date-fns ESM bundling failed');
  for (const entry of entries) {
    const file = resolve(split, relative(root, entry.esm).replace(/\.js$/, '.mjs'));
    if (!(await lstat(file)).isFile()) throw new Error(`Missing bundled date-fns entry: ${entry.specifier}`);
  }
  const commonEntry = resolve(scratch, 'cjs-entry.mjs');
  await writeFile(commonEntry, entries.map((entry, i) => `export { ${entry.cjsKeys.map((key, j) => `${key} as p${i}_${j}`).join(', ')} } from ${JSON.stringify(entry.cjs)};`).join('\n'));
  const common = await Bun.build({ entrypoints: [commonEntry], target: 'node', format: 'cjs', minify: true, sourcemap: 'none', outdir: scratch, naming: 'bundle-cjs.cjs' });
  if (!common.success) throw new AggregateError(common.logs, 'date-fns CommonJS bundling failed');
  if (await lstat(resolve(next, '_worka')).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error; })) throw new Error('date-fns bundle path already exists');
  await cp(split, resolve(next, '_worka'), { recursive: true });
  await cp(resolve(scratch, 'bundle-cjs.cjs'), resolve(next, '_worka-cjs.cjs'));
  for (const [i, entry] of entries.entries()) {
    const out = resolve(next, relative(root, entry.cjs));
    await mkdir(dirname(out), { recursive: true });
    let shared = relative(dirname(out), resolve(next, '_worka-cjs.cjs')).replaceAll('\\', '/');
    if (!shared.startsWith('.')) shared = './' + shared;
    await writeFile(out, `const m=require(${JSON.stringify(shared)});\n` + entry.cjsKeys.map((key, j) => `exports[${JSON.stringify(key)}]=m.p${i}_${j};`).join('\n'));
    const row = manifest.exports[entry.specifier];
    row.import.default = './_worka/' + relative(root, entry.esm).replaceAll('\\', '/').replace(/\.js$/, '.mjs');
  }
  manifest.module = './_worka/index.mjs';
  await writeFile(resolve(next, 'package.json'), JSON.stringify(manifest, null, 2) + '\n');
  // Windows cannot rename the current working directory. Keep the backup if
  // even restoration fails, so a failed packaging run never deletes input.
  process.chdir(dirname(root));
  const before = resolve(scratch, 'original');
  await rename(root, before);
  safeToClean = false;
  try { await rename(next, root); safeToClean = true; }
  catch (error) {
    try { await rename(before, root); safeToClean = true; }
    catch (restoreError) { throw new AggregateError([error, restoreError], `date-fns restore failed; original retained at ${before}`); }
    throw error;
  }
  console.log(JSON.stringify({ package: 'date-fns', version: manifest.version, exports: entries.length, esmFiles: esm.outputs.length }));
} finally { if (safeToClean) await rm(scratch, { recursive: true, force: true }); }

import { expect, test } from 'bun:test';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, symlink } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { bundleNoteSpectrum } from '../scripts/runtime-payload.mjs';

async function files(root: string): Promise<string[]> {
 const entries = await readdir(root, { withFileTypes: true });
 return (await Promise.all(entries.map(e => e.isDirectory() ? files(join(root, e.name)) : [join(root, e.name)]))).flat();
}

test('bundled Spectrum keeps every ESM export, shared identity, legacy files and declarations', async () => {
 const temp = await mkdtemp(join(tmpdir(), 'worka-spectrum-test-'));
 try {
  const source = dirname(createRequire(import.meta.url).resolve('@adobe/react-spectrum/package.json'));
  const sourceModules = dirname(dirname(source));
  const runtime = join(temp, 'runtime'), modules = join(runtime, 'node_modules');
  const target = join(modules, '@adobe/react-spectrum');
  await mkdir(join(modules, '@adobe'), { recursive: true });
  // Preserve the exact dependencies of the source package for both graphs.
  for (const name of await readdir(sourceModules)) {
   if (name === '@adobe') continue;
   await symlink(join(sourceModules, name), join(modules, name), process.platform === 'win32' ? 'junction' : 'dir');
  }
  for (const name of await readdir(join(sourceModules, '@adobe'))) {
   if (name === 'react-spectrum') continue;
   await symlink(join(sourceModules, '@adobe', name), join(modules, '@adobe', name), process.platform === 'win32' ? 'junction' : 'dir');
  }
  await cp(source, target, { recursive: true });
  await mkdir(join(runtime, 'bin'), { recursive: true });
  const bun = Bun.which('bun'); if (!bun) throw new Error('Bun required');
  if (process.platform === 'win32') await cp(bun, join(runtime, 'bin/bun.exe'));
  else await symlink(bun, join(runtime, 'bin/bun'));
  const result = await bundleNoteSpectrum(runtime);
  if (!result) throw new Error('Spectrum bundle missing');
  expect(result.exports).toBe(127);
  expect(result.after.files).toBeLessThan(result.before.files);
  const originalExports = join(source, 'dist/exports'), bundledExports = join(target, '_worka/dist/exports');
  for (const entry of (await files(originalExports)).filter(p => p.endsWith('.mjs'))) {
   const oldModule = await import(pathToFileURL(entry).href);
   const newModule = await import(pathToFileURL(resolve(bundledExports, relative(originalExports, entry))).href);
   expect(Object.keys(newModule).sort()).toEqual(Object.keys(oldModule).sort());
  }
  const sourceRequire = createRequire(join(source, 'package.json'));
  const targetRequire = createRequire(join(target, 'package.json'));
  expect(Object.keys(targetRequire(target)).sort()).toEqual(Object.keys(sourceRequire(source)).sort());
  const root = await import(pathToFileURL(join(bundledExports, 'index.mjs')).href);
  const button = await import(pathToFileURL(join(bundledExports, 'Button.mjs')).href);
  expect(root.Button).toBe(button.Button);
  const legacyBuild = await Bun.build({ entrypoints: [join(target, 'dist/exports/index.js')], target: 'browser', outdir: join(temp, 'legacy-output') });
  expect(legacyBuild.success).toBe(true);
  for (const path of (await files(join(source, 'dist'))).filter(p => /\.(?:js|cjs|d\.ts)$/.test(p))) {
   expect(await readFile(join(target, relative(source, path)))).toEqual(await readFile(path));
  }
 } finally { await rm(temp, { recursive: true, force: true }); }
}, 60_000);

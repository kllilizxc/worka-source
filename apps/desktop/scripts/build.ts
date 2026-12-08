import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { protectJavaScriptFile, removeSourceMaps } from '../../../scripts/protect-javascript';
const root = resolve(import.meta.dir, '..');
await mkdir(resolve(root, 'dist'), { recursive: true });
for (const name of ['main', 'preload', 'app-update-helper']) {
  const result = await Bun.build({ entrypoints: [resolve(root, `src/${name}.ts`)], outdir: resolve(root, 'dist'), naming: `${name}.cjs`, target: 'node', format: 'cjs', define: { WORKA_CUSTOM_UPDATE_BUILD: JSON.stringify(process.env.WORKA_CUSTOM_UPDATER === '1') }, minify: true, sourcemap: 'none', external: ['electron'] });
  if (!result.success) throw new AggregateError(result.logs, `Desktop ${name} build failed`);
  await protectJavaScriptFile(resolve(root, `dist/${name}.cjs`), `desktop/${name}.cjs`);
}

if (process.platform === 'darwin') {
  execFileSync('/usr/bin/clang', ['-O2', '-Wall', '-Werror', resolve(root, 'src/app-update-swap.c'), '-o', resolve(root, 'dist/app-update-swap')]);
}

// Updater dependencies are bundled into the protected main entry. Retain their
// licenses without shipping their original sources or source-map directives.
const lock = JSON.parse(await readFile(resolve(root, 'package-lock.json'), 'utf8'));
const notices: string[] = [];
for (const [path, entry] of Object.entries(lock.packages) as Array<[string, { dev?: boolean; version: string }]>) {
  if (!path || entry.dev) continue;
  const directory = resolve(root, path), manifest = JSON.parse(await readFile(resolve(directory, 'package.json'), 'utf8'));
  notices.push(`${manifest.name}@${entry.version} (${manifest.license ?? 'See license below'})`);
  const files = (await readdir(directory)).filter(file => /^(?:LICENSE|COPYING|NOTICE)(?:[.-]|$)/i.test(file));
  if (!files.length) notices.push(await readFile(resolve(root, 'licenses', `${manifest.name}-${entry.version}.txt`), 'utf8'));
  for (const file of files) notices.push(await readFile(resolve(directory, file), 'utf8'));
}
await writeFile(resolve(root, 'dist/third-party-notices.txt'), notices.join('\n\n') + '\n');

await removeSourceMaps(resolve(root, 'dist'));
await import('./icon');
if (process.platform === 'win32') {
  const { buildWindowsLauncher, windowsLauncherIcon } = await import('./windows-launcher.mjs');
  const icon = await windowsLauncherIcon(resolve(root, 'dist/icon.png'), resolve(root, 'dist/launcher.ico'));
  await buildWindowsLauncher({ output: resolve(root, 'dist/Worka.exe'), icon });
}

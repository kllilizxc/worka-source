import { createHash } from 'node:crypto';
import { cp, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { buildWeb } from '../../../scripts/build-web';
import type { PwaAssets } from '../../../src/web/pwa-worker';

/** The App ships exactly the PWA's shared application graph. No native-only
 * UI bundle or copied dependency list is maintained. */
export async function packageSharedShell(web: string, destination: string) {
  const manifest: PwaAssets = JSON.parse(await readFile(resolve(web, 'pwa-assets.json'), 'utf8'));
  if (manifest.schema !== 1 || manifest.shell !== '/workbench/offline-shell.html' || !Array.isArray(manifest.assets)
    || !manifest.assets.some(asset => asset.url === manifest.shell)) throw new Error('Invalid shared Web shell manifest');
  const staging = destination + `.staging-${crypto.randomUUID()}`;
  try {
    await mkdir(staging, { recursive: true });
    for (const asset of manifest.assets) {
      if (!/^\/workbench\/[a-zA-Z0-9_.-]+$/.test(asset.url)) throw new Error('Invalid shared Web asset path');
      const name = asset.url.slice('/workbench/'.length), file = resolve(web, name);
      if (createHash('sha256').update(await readFile(file)).digest('hex') !== asset.sha256) throw new Error(`Shared Web asset changed: ${name}`);
      await cp(file, resolve(staging, name));
    }
    await writeFile(resolve(staging, 'pwa-assets.json'), JSON.stringify(manifest));
    await mkdir(dirname(destination), { recursive: true });
    await rm(destination, { recursive: true, force: true });
    await rename(staging, destination);
  } finally { await rm(staging, { recursive: true, force: true }); }
}

if (import.meta.main) {
  const root = resolve(import.meta.dir, '../../..');
  const output = process.env.WORKA_IOS_WEB_BUILD ?? (process.env.DERIVED_FILE_DIR && resolve(process.env.DERIVED_FILE_DIR, 'worka-shared-web'));
  const resources = process.env.WORKA_IOS_RESOURCES ?? (process.env.TARGET_BUILD_DIR && process.env.UNLOCALIZED_RESOURCES_FOLDER_PATH
    && resolve(process.env.TARGET_BUILD_DIR, process.env.UNLOCALIZED_RESOURCES_FOLDER_PATH));
  if (!output || !resources) throw new Error('Run this script from the iOS build phase, or set WORKA_IOS_WEB_BUILD and WORKA_IOS_RESOURCES');
  await buildWeb(root, resolve(output));
  await packageSharedShell(resolve(output, 'web'), resolve(resources, 'SharedWorkbench'));
}

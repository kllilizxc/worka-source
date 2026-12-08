import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { html, trayHtml } from './icon-inputs';
import { iconFingerprint, installIconCache } from './icon-cache';

const renderer=resolve(import.meta.dir, 'icon-renderer.cjs');
const cache=process.env.WORKA_ICON_CACHE_DIR;
if (cache) {
  const manifest=JSON.parse(await readFile(resolve(import.meta.dir, '../package.json'),'utf8'));
  const fingerprint=iconFingerprint(html,trayHtml,await readFile(renderer),manifest.devDependencies.electron);
  await installIconCache(resolve(cache),resolve(import.meta.dir,'../dist'),fingerprint);
} else {
  // Render the product's existing mark and tokens; do not redraw or recolor it.
  const child = Bun.spawn(['node', renderer, html, trayHtml], { stdout: 'inherit', stderr: 'inherit' });
  if (await child.exited !== 0) throw new Error('Worka icon generation failed');
}

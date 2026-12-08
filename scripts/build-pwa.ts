import { createHash } from 'node:crypto';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { relative, resolve } from 'node:path';
import { parse } from 'es-module-lexer/js';
import { generateWebIcon } from './build-web-icon';
import type { PwaAssets } from '../src/web/pwa-worker';

/** One browser build supplies both the installed PWA and the iOS bundle. Only
 * the current graph is listed, even when older hashes remain for live pages. */
export async function buildPwa(root: string, output: string, browserFiles: readonly string[]) {
  await Promise.all([generateWebIcon(root, resolve(output, 'icon-192.png'), 192), generateWebIcon(root, resolve(output, 'icon-512.png'), 512)]);
  const manifest = {
    id: '/workbench/', name: 'Worka', short_name: 'Worka', lang: 'zh-CN',
    start_url: '/workbench/', scope: '/workbench/', display: 'standalone',
    icons: [192, 512].map(size => ({ src: `./icon-${size}.png`, sizes: `${size}x${size}`, type: 'image/png', purpose: 'any maskable' })),
  };
  await writeFile(resolve(output, 'manifest.webmanifest'), JSON.stringify(manifest));
  const original = await readFile(resolve(output, 'index.html'), 'utf8');
  const entry = /<script\b[^>]*\bsrc="\.\/(chunk-[A-Za-z0-9_-]+\.js)"/.exec(original)?.[1];
  // Preload only the startup graph (entry's direct imports such as mount-workbench
  // plus their transitive static imports) so lazy dialogs/tools never starve weak links.
  const browserChunkSet = new Set(
    browserFiles.map(path => relative(output, path)).filter(path => /^chunk-[A-Za-z0-9_-]+\.js$/.test(path)),
  );
  const startupPreloadSet = new Set<string>();
  const queue: string[] = [];
  if (entry) {
    for (const spec of parse(await readFile(resolve(output, entry), 'utf8'))[0]) {
      if (spec.n && spec.n.startsWith('./')) {
        const rel = spec.n.slice(2);
        if (rel !== entry && browserChunkSet.has(rel) && !startupPreloadSet.has(rel)) {
          startupPreloadSet.add(rel);
          queue.push(rel);
        }
      }
    }
  }
  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const spec of parse(await readFile(resolve(output, current), 'utf8'))[0]) {
      // Follow only static ESM imports (d === -1), excluding dynamic import(...) boundaries.
      if (spec.d === -1 && spec.n && spec.n.startsWith('./')) {
        const rel = spec.n.slice(2);
        if (rel !== entry && browserChunkSet.has(rel) && !startupPreloadSet.has(rel)) {
          startupPreloadSet.add(rel);
          queue.push(rel);
        }
      }
    }
  }
  // Bun also emits hints for the entry's static imports. Publish each startup
  // module once, with its size on the same hint the owner gateway rewrites.
  const shell = original.replace(/<link\b[^>]*\brel=["']modulepreload["'][^>]*>/gi, tag => {
    const file = /\bhref=["']\.\/([^"']+)["']/.exec(tag)?.[1];
    return file && startupPreloadSet.has(file) ? '' : tag;
  });
  const jsPreloads = await Promise.all([...startupPreloadSet].map(async file => {
    const { size } = await stat(resolve(output, file));
    return `<link rel="modulepreload" crossorigin href="./${file}" data-worka-opening-preload="${size}" />`;
  }));
  const html = shell.replace('</head>', `${jsPreloads.join('')}<link rel="apple-touch-icon" sizes="180x180" href="./apple-touch-icon.png" /><link rel="manifest" crossorigin="use-credentials" href="./manifest.webmanifest"></head>`);
  // Compute a stable build generation across all non-HTML shell assets + worker,
  // stamp that version onto HTML, and then hash offline-shell.html into the manifest.
  const nonHtmlFiles = [...new Set([...browserFiles.map(path => relative(output, path)).filter(path => path !== 'index.html'),
    'manifest.webmanifest', 'icon-192.png', 'icon-512.png'])].sort();
  const nonHtmlAssets = await Promise.all(nonHtmlFiles.map(async path => {
    if (!/^[a-zA-Z0-9_.-]+$/.test(path)) throw new Error(`Unexpected shell asset path: ${path}`);
    return { url: `/workbench/${path}`, sha256: createHash('sha256').update(await readFile(resolve(output, path))).digest('hex') };
  }));
  const workerSource = await readFile(resolve(root, 'src/web/pwa-worker.ts'));
  const prelimHash = createHash('sha256').update(JSON.stringify(nonHtmlAssets)).update(workerSource).update(html).digest('hex');
  const stampedHtml = html.replace(/<html\b/i, `<html data-worka-shell-version="${prelimHash}"`);
  await Promise.all(['index.html', 'offline-shell.html'].map(name => writeFile(resolve(output, name), stampedHtml)));
  const shellAsset = { url: '/workbench/offline-shell.html', sha256: createHash('sha256').update(stampedHtml).digest('hex') };
  const assets = [...nonHtmlAssets, shellAsset].sort((a, b) => a.url.localeCompare(b.url));
  const metadata: PwaAssets = {
    schema: 1, version: prelimHash,
    shell: '/workbench/offline-shell.html', assets,
  };
  await writeFile(resolve(output, 'pwa-assets.json'), JSON.stringify(metadata));
  const worker = await Bun.build({ entrypoints: [resolve(root, 'src/web/pwa-worker.ts')], outdir: output,
    naming: 'service-worker.js', format: 'iife', target: 'browser', minify: true,
    define: { __WORKA_PWA_MANIFEST__: JSON.stringify(metadata) },
  });
  if (!worker.success) throw new AggregateError(worker.logs, '离线启动资源构建失败');
  return metadata;
}

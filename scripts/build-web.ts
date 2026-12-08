import { resolve } from 'node:path';
import { existsSync } from 'node:fs';
import { mkdir, rm, cp, rename, readFile, writeFile, readdir } from 'node:fs/promises';
import { generateWebIcon } from './build-web-icon';
import { buildPwa } from './build-pwa';
import { buildNoteRuntime } from './build-note-runtime';
import { buildNativeComponentClient } from './build-native-component';
import { buildNativeUi } from './build-native-ui';
import { NOTE_SNAPSHOT_ASSET } from '../src/dom-snapshot-contract';
import { PRESENTER_ASSET } from '../src/web/desktop/canvas/protocol';
import { cssTextAttributePlugin } from './css-text-plugin';
import { brotliCompress, constants } from 'node:zlib';
import {promisify} from 'node:util';

/** Retain at most the immediately preceding build's hashed chunks so an open
 * remote page mid-lazy-import does not 404 across a local rebuild, without
 * accumulating unbounded historical assets across repeated builds. */
export async function copyRetainedChunks(sourceWeb: string, destination: string) {
  let raw: string;
  try { raw = await readFile(resolve(sourceWeb, 'pwa-assets.json'), 'utf8'); } catch { return; }
  let parsed: { assets?: { url?: string }[] };
  try { parsed = JSON.parse(raw); } catch { return; }
  await mkdir(destination, { recursive: true });
  for (const item of parsed.assets ?? []) {
    const name = typeof item?.url === 'string' && item.url.startsWith('/workbench/') ? item.url.slice('/workbench/'.length) : '';
    if (!/^chunk-[A-Za-z0-9_-]{8,64}\.(?:js|css)$/.test(name)) continue;
    for (const candidate of [name, `${name}.br`]) {
      const from = resolve(sourceWeb, candidate);
      if (await Bun.file(from).exists()) await cp(from, resolve(destination, candidate));
    }
  }
}

/** Runtime URLs are immutable and may still be referenced by an open document.
 * Development rebuilds retain every published generation; a stopped-host clean
 * build is the explicit reclamation boundary. Do not copy temporary build dirs. */
export async function copyRetainedNoteRuntimes(sourceWeb: string, destination: string) {
  let entries;
  try { entries = await readdir(resolve(sourceWeb, 'note-runtime'), { withFileTypes: true }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^v[a-f0-9]{16}$/.test(entry.name)) continue;
    await cp(resolve(sourceWeb, 'note-runtime', entry.name), resolve(destination, 'note-runtime', entry.name), { recursive: true });
  }
}

export async function buildGeneratedCss(root: string) {
  const cssExit = await Bun.spawn([process.execPath, 'node_modules/@tailwindcss/cli/dist/index.mjs', '-i', 'src/web/styles.css', '-o', 'src/web/generated.css'], { cwd: root, stdout: 'inherit', stderr: 'inherit' }).exited;
  if (cssExit !== 0) throw new Error('样式构建失败');
}

/** Build only browser assets; leave the running host and note data intact. */
export async function buildWeb(
  root: string,
  output: string,
  preserveAssets: boolean | string = false,
  options: { brotliQuality?: number; skipCssGeneration?: boolean } = {},
) {
  if (!options.skipCssGeneration) await buildGeneratedCss(root);
  const brotliQuality = options.brotliQuality ?? constants.BROTLI_MAX_QUALITY;
  await mkdir(output, { recursive: true });
  const web = resolve(output, 'web');
  const staging = resolve(output, `.web-${crypto.randomUUID()}`);
  const previous = resolve(output, `.web-previous-${crypto.randomUUID()}`);
  let moved = false;
  try {
    await mkdir(staging, { recursive: true });
    const retainedSource = typeof preserveAssets === 'string' ? preserveAssets : preserveAssets ? web : undefined;
    if (retainedSource) {
      await Promise.all([
        copyRetainedChunks(retainedSource, staging),
        copyRetainedNoteRuntimes(retainedSource, staging),
      ]);
    }
    // The running host keeps its native and shared note asset versions mounted.
    const nativeAssets = retainedSource ? resolve(retainedSource, 'native-dsh') : undefined;
    if (nativeAssets && existsSync(nativeAssets)) {
      await cp(nativeAssets, resolve(staging, 'native-dsh'), { recursive: true });
    }
    const noteRuntime = resolve(web, 'note-runtime');
    const keepNoteRuntime = preserveAssets === true && existsSync(resolve(noteRuntime, 'current.json'));
    if (keepNoteRuntime) {
      await cp(noteRuntime, resolve(staging, 'note-runtime'), { recursive: true });
    }
    const [browser, snapshot, presenter, owner, shared] = await Promise.all([
      (async () => {
        const qrNotices = await Promise.all(['LICENSE', 'dijkstrajs-LICENSE.md'].map(name => readFile(resolve(root, 'vendor/qrcode', name), 'utf8')));
        const htmlRoot = resolve(root, `src/web/.build-${crypto.randomUUID()}`);
        await mkdir(htmlRoot, { recursive: true });
        try {
          const html = (await readFile(resolve(root, 'src/web/index.html'), 'utf8'))
            .replace(/\s*<link\b[^>]*rel=["']apple-touch-icon["'][^>]*>/i, '')
            .replace('src="./main.tsx"', 'src="../main.tsx"');
          await writeFile(resolve(htmlRoot, 'index.html'), html);
          const extraSplitEntries: string[] = [];
          if (existsSync(resolve(root, 'src/web/ui-messages.ts')) && existsSync(resolve(root, 'node_modules/react'))) {
            const vendorEntry = resolve(htmlRoot, 'vendor-split.ts');
            await writeFile(vendorEntry, [
              'export * as React from "react";',
              'export * as ReactJSX from "react/jsx-runtime";',
              'export * as ReactDOM from "react-dom";',
              'export * as ReactDOMClient from "react-dom/client";',
              'export * as TwMerge from "tailwind-merge";',
            ].join('\n'));
            const localesEntry = resolve(htmlRoot, 'locales-split.ts');
            await writeFile(localesEntry, [
              'export * from "../ui-messages";',
              'export * from "../desktop-archive-messages";',
            ].join('\n'));
            extraSplitEntries.push(vendorEntry, localesEntry);
          }
          const built = await Bun.build({ banner: `/*! QR code dependencies (MIT)\n${qrNotices.join('\n').replaceAll('*/', '* /')}*/`, entrypoints: [resolve(htmlRoot, 'index.html'), ...extraSplitEntries], outdir: staging, target: 'browser', splitting: true, minify: true, plugins: [cssTextAttributePlugin()], define: { 'process.env.NODE_ENV': '"production"' } });
          if (!built.success) throw new AggregateError(built.logs, '前端构建失败');
          await Promise.all(['vendor-split.js', 'locales-split.js'].map(stub => rm(resolve(staging, stub), { force: true })));
          return {
            ...built,
            outputs: built.outputs.filter(item => !item.path.endsWith('/vendor-split.js') && !item.path.endsWith('/locales-split.js')),
          };
        } finally { await rm(htmlRoot, { recursive: true, force: true }); }
      })(),
      Bun.build({ entrypoints: [resolve(root, 'src/runtime-snapshot-client.ts')], outdir: staging,
        naming: NOTE_SNAPSHOT_ASSET, format: 'iife', target: 'browser', minify: true }).then(res => {
        if (!res.success) throw new AggregateError(res.logs, '便笺快照运行时构建失败');
        return res;
      }),
      Bun.build({ entrypoints: [resolve(root, 'src/web/desktop/canvas/presenter.worker.ts')], outdir: staging,
        naming: PRESENTER_ASSET, format: 'esm', target: 'browser', minify: true }).then(res => {
        if (!res.success) throw new AggregateError(res.logs, '桌面呈现线程构建失败');
        return res;
      }),
      Bun.build({ entrypoints: [resolve(root, 'src/remote-web/index.html')], outdir: resolve(staging, 'owner'), target: 'browser', minify: true, plugins: [cssTextAttributePlugin()], define: { 'process.env.NODE_ENV': '"production"' } }).then(res => {
        if (!res.success) throw new AggregateError(res.logs, '设备连接页面构建失败');
        return res;
      }),
      Bun.build({ entrypoints: [resolve(root, 'src/share-web/index.html')], outdir: resolve(staging, 'remote'), target: 'browser', minify: true, plugins: [cssTextAttributePlugin()], define: { 'process.env.NODE_ENV': '"production"' } }).then(res => {
        if (!res.success) throw new AggregateError(res.logs, '共享前端构建失败');
        return res;
      }),
      (async () => {
        await generateWebIcon(root);
        await cp(resolve(root, 'src/web/apple-touch-icon.png'), resolve(staging, 'apple-touch-icon.png'));
      })(),
      keepNoteRuntime ? Promise.resolve() : buildNoteRuntime(root, staging, { brotliQuality }),
      cp(resolve(root, 'node_modules/modern-screenshot/LICENSE'), resolve(staging, 'modern-screenshot.LICENSE')),
    ]);
    await buildPwa(root, staging, [...browser.outputs, ...presenter.outputs].map(file => file.path));
    // Precompress Brotli once. sendFile already streams gzip on demand for
    // gzip-only browsers, so shipping a second compressed copy increases
    // desktop update size without improving the normal Brotli path.
    await Promise.all([...browser.outputs,...snapshot.outputs,...presenter.outputs,...owner.outputs,...shared.outputs].filter(file=>/\.(?:js|css)$/.test(file.path)).map(async file=>{
      const body=Buffer.from(await file.arrayBuffer());
      const br=await promisify(brotliCompress)(body,{params:{[constants.BROTLI_PARAM_QUALITY]:brotliQuality}});
      await Promise.all([Bun.write(file.path+'.br',br),rm(file.path+'.gz',{force:true})]);
    }));
    if (existsSync(web)) { await rename(web, previous); moved = true; }
    try { await rename(staging, web); }
    catch (error) { if (moved) await rename(previous, web); throw error; }
    if (moved) await rm(previous, { recursive: true, force: true });
    console.log(`Browser assets ready: ${web}`);
  } finally { await rm(staging, { recursive: true, force: true }); }
}

if (import.meta.main) {
  const root = resolve(import.meta.dir, '..');
  const output = resolve(process.env.WORKA_BUILD_OUTPUT ?? resolve(root, 'dist'));
  const development = process.env.WORKA_CLEAN_BUILD !== '1' && !process.env.WORKA_APP_EDITION;
  await buildWeb(root, output, true, { brotliQuality: development ? 4 : undefined });
  await buildNativeComponentClient(resolve(root, 'vendor/dsh-conversation'), resolve(output, 'native-conversation'), '@deepseek-ai/dsh-client-ui-conversation');
  await buildNativeUi(root, output, development);
}

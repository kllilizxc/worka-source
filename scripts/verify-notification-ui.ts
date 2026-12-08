/** TEST ONLY. Production component fixture; no host, backend, model or remote requests. */
import { resolve, basename } from 'node:path';
import { mkdir } from 'node:fs/promises';
const root = resolve(import.meta.dir, '..');
const output = resolve(root, '.verification/notification-stack-ui');
await mkdir(output, { recursive: true });
const generated = resolve(output, 'generated.css');
const css = Bun.spawn([process.execPath, 'node_modules/@tailwindcss/cli/dist/index.mjs', '-i', 'src/web/styles.css', '-o', generated], { cwd: root, stdout: 'ignore', stderr: 'inherit' });
if (await css.exited) throw Error('Fixture CSS build failed');
const result = await Bun.build({ entrypoints: [resolve(root, 'tests/web/fixtures/notification-stack.tsx')], outdir: output, naming: 'fixture.[ext]', target: 'browser', minify: false,
  define: { 'process.env.NODE_ENV': '"production"' }, plugins: [{ name: 'fixture-css', setup(build) {
    build.onResolve({ filter: /generated\.css$/ }, args => resolve(args.resolveDir, args.path) === resolve(root, 'src/web/generated.css') ? { path: generated } : undefined);
  } }] });
if (!result.success) throw new AggregateError(result.logs, 'Fixture build failed');
const assets = new Map(result.outputs.map(file => [`/${basename(file.path)}`, file.path]));
const server = Bun.serve({ hostname: '127.0.0.1', port: Number(process.env.PORT ?? 5180), fetch(request) {
  const path = new URL(request.url).pathname;
  const headers = { 'Cache-Control': 'no-store', 'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'none'; font-src 'self'; base-uri 'none'; form-action 'none'" };
  if (request.method !== 'GET') return new Response('Fixture only', { status: 405 });
  if (path === '/') return new Response('<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"><title>Worka · 正式通知组件验收</title><link rel="stylesheet" href="/fixture.css"><div id="root"></div><script type="module" src="/fixture.js"></script></html>', { headers: { ...headers, 'Content-Type': 'text/html; charset=utf-8' } });
  const asset = assets.get(path); return asset ? new Response(Bun.file(asset), { headers }) : new Response('Not found', { status: 404 });
} });
console.log(`Notification fixture: ${server.url}`);

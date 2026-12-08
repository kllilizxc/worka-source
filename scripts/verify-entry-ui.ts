/** TEST ONLY: build/serve a manual component fixture. Never starts a browser or host. */
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';

const root = resolve(import.meta.dir, '..');
export const entryFixtureCsp = [
  "default-src 'none'", "script-src 'self'", "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:", "font-src 'self' data:", "connect-src 'none'",
  "frame-src 'self'", "frame-ancestors 'self'", "form-action 'none'", "base-uri 'none'", "object-src 'none'",
].join('; ');

export async function buildEntryFixture(outdir?: string) {
  const directory = outdir ? resolve(outdir) : await mkdtemp(join(tmpdir(), 'worka-entry-ui-'));
  await mkdir(directory, { recursive: true });
  // Match build-web.ts's Tailwind input, but keep derived CSS in test output.
  // The production generated.css is ignored by Git and need not exist at all.
  const generated = join(directory, 'entry-generated.css');
  const css = Bun.spawn([process.execPath, 'node_modules/@tailwindcss/cli/dist/index.mjs', '-i', 'src/web/styles.css', '-o', generated], { cwd: root, stdout: 'ignore', stderr: 'pipe' });
  const [cssExit, cssErrors] = await Promise.all([css.exited, new Response(css.stderr).text()]);
  if (cssExit !== 0) throw new Error(`Fixture Tailwind build failed: ${cssErrors}`);
  const result = await Bun.build({
    entrypoints: [join(root, 'tests/web/fixtures/entry/fixture.tsx')], outdir: directory,
    target: 'browser', format: 'esm', naming: 'fixture.[ext]', minify: false,
    define: { 'process.env.NODE_ENV': '"production"' },
    plugins: [{ name: 'entry-fixture-generated-css', setup(build) {
      build.onResolve({ filter: /generated\.css$/ }, args => resolve(args.resolveDir, args.path) === join(root, 'src/web/generated.css') ? { path: generated } : undefined);
    } }],
  });
  if (!result.success) throw new AggregateError(result.logs, 'Entry fixture build failed');
  const assets = new Map(result.outputs.map(output => [`/${basename(output.path)}`, output.path]));
  if (!assets.has('/fixture.js') || !assets.has('/fixture.css')) throw new Error('Missing fixture JS or CSS');
  return { directory, assets };
}

const documentHead = '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="theme-color" content="#ffffff"><title>Worka entry UI · TEST ONLY</title>';
const fixtureHtml = `${documentHead}<link rel="stylesheet" href="/fixture.css"></head><body><div id="root"></div><script type="module" src="/fixture.js"></script></body></html>`;
function wrapperHtml(width: 390 | 1280, search: string) {
  // Query values are URL-encoded before entering HTML attributes; no user HTML.
  const safeSearch = new URLSearchParams(search).toString().replaceAll('&', '&amp;').replaceAll('"', '&quot;');
  return `${documentHead}<style>body{margin:0;background:#ddd;color:#222;font:14px system-ui}header{padding:12px;display:flex;gap:16px;flex-wrap:wrap}iframe{display:block;width:${width}px;height:900px;border:0;margin:0 auto;background:white}main{overflow:auto}a{color:inherit}</style></head><body><header><strong>TEST ONLY · ${width} CSS px</strong><a href="/390?${safeSearch}">390px</a><a href="/1280?${safeSearch}">1280px</a><a href="/fixture?${safeSearch}">直接打开</a><span>外框只设置 iframe 视口，不改产品 CSS；不会打开浏览器或连接服务。</span></header><main><iframe title="Worka production components · ${width}px" src="/fixture?${safeSearch}"></iframe></main></body></html>`;
}

export function serveEntryFixture(build: Awaited<ReturnType<typeof buildEntryFixture>>, port = 4319) {
  return Bun.serve({
    hostname: '127.0.0.1', port,
    fetch(request) {
      // Deliberately never read/log/reflect request headers, cookies or credentials.
      const url = new URL(request.url);
      const headers = { 'Content-Security-Policy': entryFixtureCsp, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' };
      if (request.method !== 'GET' && request.method !== 'HEAD') return new Response('Static fixture only', { status: 405, headers });
      if (url.pathname === '/health') return new Response(request.method === 'HEAD' ? null : 'entry-ui-fixture-only', { headers });
      if (url.pathname === '/fixture') return new Response(request.method === 'HEAD' ? null : fixtureHtml, { headers: { ...headers, 'Content-Type': 'text/html; charset=utf-8' } });
      if (url.pathname === '/' || url.pathname === '/390' || url.pathname === '/1280') {
        const width = url.pathname === '/390' ? 390 : 1280;
        return new Response(request.method === 'HEAD' ? null : wrapperHtml(width, url.search), { headers: { ...headers, 'Content-Type': 'text/html; charset=utf-8' } });
      }
      const asset = build.assets.get(url.pathname);
      if (asset) return new Response(request.method === 'HEAD' ? null : Bun.file(asset), { headers: { ...headers, 'Content-Type': asset.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8' } });
      return new Response('Not found; no host, API or proxy is available', { status: 404, headers });
    },
  });
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  let port = 4319, outdir: string | undefined, buildOnly = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--build-only') buildOnly = true;
    else if (arg === '--port') { const raw = args[++i]; if (!raw || !/^\d+$/.test(raw)) throw new Error('--port needs an integer'); port = Number(raw); if (port > 65535) throw new Error('--port must be 0–65535'); }
    else if (arg === '--outdir') { outdir = args[++i]; if (!outdir) throw new Error('--outdir needs a path'); }
    else throw new Error(`Unknown argument: ${arg}. Use --port N, --outdir PATH or --build-only.`);
  }
  const build = await buildEntryFixture(outdir);
  console.log(`Built TEST ONLY fixture: ${build.directory}`);
  if (!buildOnly) {
    const server = serveEntryFixture(build, port);
    console.log(`Manual fixture: http://127.0.0.1:${server.port}/1280`);
    console.log(`Narrow fixture: http://127.0.0.1:${server.port}/390`);
    console.log('No browser started. No live backend. Ctrl-C to stop.');
    let stopping = false;
    const stop = async () => { if (stopping) return; stopping = true; await server.stop(true); if (!outdir) await rm(build.directory, { recursive: true, force: true }); process.exit(0); };
    process.on('SIGINT', () => { void stop(); }); process.on('SIGTERM', () => { void stop(); });
  }
}

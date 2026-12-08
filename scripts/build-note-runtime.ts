import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, readdir, rename, rm, writeFile, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { brotliCompress, constants } from 'node:zlib';
import { promisify } from 'node:util';
import { NOTE_RUNTIME_UI_COMPONENTS } from '../src/note-runtime-contract';
import { NOTE_RUNTIME_GRAPH_FILE, rewriteNoteRuntimeChunks } from '../src/note-runtime-assets';

const CORE_PACK_SEED_ENTRIES = new Set([
  'react.js',
  'jsx-runtime.js',
  'react-dom.js',
  'react-dom-client.js',
  'react-router.js',
  'workbench-react.js',
  'workbench-react-internal.js',
  'workbench-runtime.js',
  'workbench-runtime-internal.js',
  'workbench-runtime-view.js',
  'zod.js',
  'worka-utils.js',
  'ui-button.js',
  'ui-badge.js',
  'ui-input.js',
  'ui-card.js',
  'ui-tabs.js',
  'ui-scroll-area.js',
  'ui-separator.js',
  'ui-skeleton.js',
]);

/** A single splitting build makes all public facades share React and SDK identity. */
export async function buildNoteRuntime(root: string, web: string, options: { brotliQuality?: number } = {}): Promise<void> {
  const brotliQuality = options.brotliQuality ?? constants.BROTLI_MAX_QUALITY;
  if (!Bun.semver.satisfies(Bun.version, '>=1.4.4')) throw new Error(`Building the shared note runtime requires Bun 1.4.4 or newer (found ${Bun.version}).`);
  const sources = await mkdtemp(resolve(root, '.note-runtime-sources-'));
  const destination = resolve(web, 'note-runtime');
  const building = resolve(destination, `.build-${crypto.randomUUID()}`);
  const entries: Record<string, { module: string; default?: boolean }> = {
    react: { module: 'react', default: true },
    'jsx-runtime': { module: 'react/jsx-runtime', default: true },
    'react-dom': { module: 'react-dom', default: true },
    'react-dom-client': { module: 'react-dom/client', default: true },
    'react-router': { module: 'react-router' },
    'worka-ui': { module: '@realiz3r/worka-ui' },
    ...Object.fromEntries(NOTE_RUNTIME_UI_COMPONENTS.map(name => [`ui-${name}`, { module: `@realiz3r/worka-ui/components/ui/${name}` }])),
    'worka-charts': { module: '@realiz3r/worka-ui/components/charts' },
    'worka-utils': { module: '@realiz3r/worka-ui/lib/utils' },
    recharts: { module: 'recharts' }, 'lucide-react': { module: 'lucide-react' },
    'workbench-react': { module: '@dsh-workbench/react' },
    'workbench-react-internal': { module: '@dsh-workbench/react/internal' },
    'workbench-runtime': { module: '@dsh-workbench/runtime' },
    'workbench-runtime-internal': { module: '@dsh-workbench/runtime/internal' },
    'workbench-runtime-view': { module: '@dsh-workbench/runtime/view' },
    zod: { module: 'zod', default: true },
  };
  try {
    await mkdir(building, { recursive: true });
    // Bun needs explicit named exports when wrapping CommonJS React packages.
    const commonjs = ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client'];
    // Probe in a fresh production process so an earlier development-mode
    // CommonJS import cannot change the exports captured for this build.
    const probe = Bun.spawn([process.execPath, '-e', `const names = ${JSON.stringify(commonjs)}; const out = {}; for (const name of names) out[name] = Object.keys(await import(name)).filter(key => key !== 'default' && key !== '__esModule'); process.stdout.write(JSON.stringify(out));`], { cwd: root, env: { ...process.env, NODE_ENV: 'production' }, stdout: 'pipe', stderr: 'pipe' });
    const [probeOut, probeError, probeExit] = await Promise.all([new Response(probe.stdout).text(), new Response(probe.stderr).text(), probe.exited]);
    if (probeExit !== 0) throw new Error(`React export discovery failed: ${probeError}`);
    const commonjsExports = JSON.parse(probeOut) as Record<string, string[]>;
    const paths = await Promise.all(Object.entries(entries).map(async ([name, entry]) => {
      const path = resolve(sources, `${name}.ts`);
      const names = commonjsExports[entry.module];
      await writeFile(path, names
        ? `export { ${[...names, 'default'].join(', ')} } from ${JSON.stringify(entry.module)};\n`
        : `export * from ${JSON.stringify(entry.module)};\n${entry.default ? `export { default } from ${JSON.stringify(entry.module)};\n` : ''}`);
      return path;
    }));
    const result = await Bun.build({ entrypoints: paths, outdir: building, target: 'browser', format: 'esm', splitting: true,
      naming: { entry: '[name].js', chunk: '[name]-[hash].js' }, minify: true, define: { 'process.env.NODE_ENV': '"production"' } });
    if (!result.success) throw new AggregateError(result.logs, '便笺共享运行时构建失败');
    const styles = await Promise.all(['scrollbars.css', 'control-selection.css', 'design-tokens.css', 'design-kit.css']
      .map(name => readFile(resolve(root, 'sdk/runtime/src', name), 'utf8')));
    const designCss = styles.join('\n');
    await writeFile(resolve(building, 'design.css'), designCss);
    const builtFiles = (await readdir(building)).sort();
    if (!Object.keys(entries).every(name => builtFiles.includes(`${name}.js`)) || builtFiles.some(name => !/^[A-Za-z0-9_-]+\.(?:js|css)$/.test(name)))
      throw new Error('便笺共享运行时包含意外资源');
    const jsFiles = builtFiles.filter(name => name.endsWith('.js'));
    const graph: Record<string, string[]> = {};
    await Promise.all(jsFiles.map(async name => {
      const source = await readFile(resolve(building, name), 'utf8');
      graph[name] = rewriteNoteRuntimeChunks(source).deps;
    }));
    const entryFileNames = Object.keys(entries).map(name => `${name}.js`);
    const coreSeeds = entryFileNames.filter(name => CORE_PACK_SEED_ENTRIES.has(name));
    const coreSet = new Set<string>();
    const queue = [...coreSeeds];
    while (queue.length) {
      const next = queue.pop()!;
      if (coreSet.has(next)) continue;
      coreSet.add(next);
      for (const dep of graph[next] ?? []) if (!coreSet.has(dep)) queue.push(dep);
    }
    const sortedGraph = Object.fromEntries(jsFiles.map(name => [name, graph[name]!]));
    await writeFile(
      resolve(building, NOTE_RUNTIME_GRAPH_FILE),
      JSON.stringify({ core: [...coreSet].sort(), graph: sortedGraph }) + '\n',
    );
    const files = (await readdir(building)).sort();
    if (files.some(name => name !== NOTE_RUNTIME_GRAPH_FILE && !/^[A-Za-z0-9_-]+\.(?:js|css)$/.test(name)))
      throw new Error('便笺共享运行时包含意外资源');
    const hash = createHash('sha256');
    for (const name of files) hash.update(name).update('\0').update(await readFile(resolve(building, name)));
    const version = `v${hash.digest('hex').slice(0, 16)}`;
    const final = resolve(destination, version);
    // Finish compressed companions before publishing the immutable directory.
    await Promise.all(files.filter(name => name !== NOTE_RUNTIME_GRAPH_FILE).map(async name => {
      const path = resolve(building, name), body = await readFile(path);
      const br = await promisify(brotliCompress)(body, { params: { [constants.BROTLI_PARAM_QUALITY]: brotliQuality } });
      await writeFile(path + '.br', br);
    }));
    try { await stat(final); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      await rename(building, final);
    }
    const manifest = resolve(destination, `.current-${crypto.randomUUID()}.json`);
    try {
      await writeFile(manifest, JSON.stringify({ version }) + '\n');
      await rename(manifest, resolve(destination, 'current.json'));
    } finally { await rm(manifest, { force: true }); }
  } finally {
    await rm(sources, { recursive: true, force: true });
    await rm(building, { recursive: true, force: true });
  }
}

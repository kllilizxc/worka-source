import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

/** Compile the managed service and CLI; resources remain in their published plugin directory. */
export async function buildFeatureTracker(root: string, output: string): Promise<void> {
  const destination = resolve(output, 'feature-tracker');
  await rm(destination, { recursive: true, force: true });
  await mkdir(destination, { recursive: true });
  for (const [name, source, target] of [
    ['backend', 'src/backend.js', 'node'],
    ['managed', 'runtime/scripts/managed.ts', 'bun'],
    ['cli', 'runtime/scripts/cli.ts', 'bun'],
  ] as const) {
    const result = await Bun.build({
      entrypoints: [resolve(root, 'plugins/feature-tracker', source)],
      outdir: destination, naming: `${name}.js`, target, format: 'esm', packages: 'external',
      minify: true, sourcemap: 'none',
    });
    if (!result.success) throw new AggregateError(result.logs, `Feature Tracker ${name} build failed`);
  }
  // The standalone Tracker page is a runtime asset, not editable note source.
  // Preserve its markup/styles while compiling its one reviewed inline module.
  const html = await readFile(resolve(root, 'plugins/feature-tracker/runtime/assets/index.html'), 'utf8');
  const modules = [...html.matchAll(/<script\b[^>]*type=["']module["'][^>]*>([\s\S]*?)<\/script>/gi)];
  const scripts = [...html.matchAll(/<script\b[^>]*>[\s\S]*?<\/script>/gi)];
  if (modules.length !== 1 || scripts.length !== 1) throw new Error('Feature Tracker inline script layout changed; review its release compiler');
  const source = modules[0]!;
  const browser = await Bun.build({
    entrypoints: ['worka-feature-tracker-inline'], target: 'browser', format: 'esm',
    minify: true, sourcemap: 'none',
    plugins: [{name: 'feature-tracker-inline', setup(build) {
      build.onResolve({filter: /^\/branch-state\.js$/}, () => ({path:'/branch-state.js',external:true}));
      build.onResolve({filter: /^worka-feature-tracker-inline$/}, () => ({path:'worka-feature-tracker-inline',namespace:'worka-inline'}));
      build.onLoad({filter: /.*/,namespace:'worka-inline'}, () => ({contents:source[1]!,loader:'js'}));
    }}],
  });
  if (!browser.success) throw new AggregateError(browser.logs, 'Feature Tracker browser asset build failed');
  const javascript = await browser.outputs[0]!.text();
  // Guard against closing the HTML script element inside a generated string.
  const replacement = '<script type="module">' + javascript.replace(/<\/script/gi, '<\\/script') + '</script>';
  await mkdir(resolve(destination, 'assets'), {recursive:true});
  const branch = await Bun.build({
    entrypoints: [resolve(root, 'plugins/feature-tracker/template/branch-state.js')],
    outdir: resolve(destination, 'assets'), naming: 'branch-state.js',
    target: 'browser', format: 'esm', minify: true, sourcemap: 'none',
  });
  if (!branch.success) throw new AggregateError(branch.logs, 'Feature Tracker branch state asset build failed');
  await writeFile(resolve(destination, 'assets/index.html'), html.slice(0, source.index!) + replacement + html.slice(source.index! + source[0].length));
}

if (import.meta.main) await buildFeatureTracker(resolve(import.meta.dir, '..'), resolve(process.env.WORKA_BUILD_OUTPUT ?? 'dist'));

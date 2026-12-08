import packageManifest from '../package.json';
import { cp, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

const sourceDirectories = new Set(['src', 'sdk', 'scripts', 'plugins', 'templates', 'skills', 'vendor', 'apps', 'docs', 'design', 'tests', 'node_modules', '.git', '.agents', '.codex']);
const within = (parent: string, child: string) => {
  const path = relative(parent, child);
  return !path || (!isAbsolute(path) && path.split(/[\\/]/)[0] !== '..');
};

/** Validate without clearing output: a failed compilation must preserve prior files. */
async function validateSdkOutput(root: string, output: string): Promise<void> {
  if (within(output, root)) throw new Error('SDK build output cannot be the repository or its ancestor');
  const first = relative(root, output).split(/[\\/]/)[0]!;
  if (within(root, output) && sourceDirectories.has(first)) throw new Error('SDK build output cannot replace a source directory');
  for (let current = output; ; current = dirname(current)) {
    try {
      const stat = await lstat(current);
      if (stat.isSymbolicLink()) throw new Error('SDK build output cannot use a symlink');
      if (!stat.isDirectory()) throw new Error('SDK build output must be a directory');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (current === root || dirname(current) === current) break;
  }
  if (output !== resolve(root, 'dist/sdk')) {
    try {
      if ((await readdir(output)).length) throw new Error('Alternate SDK build output must be new or empty');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
}

/** Build standalone SDK packages without changing source-checkout resolution. */
export async function buildSdk(root: string, output = resolve(root, 'dist/sdk')): Promise<string> {
  root = await realpath(root);
  output = resolve(output);
  const sourceRoot = resolve(root, 'sdk');
  await validateSdkOutput(root, output);
  await mkdir(dirname(output), { recursive: true });
  const stage = await mkdtemp(join(dirname(output), '.worka-sdk-'));
  try {
    const runtimeExports = JSON.parse(await readFile(resolve(sourceRoot, 'runtime/package.json'), 'utf8')).exports as Record<string, { types: string; import: string }>;
    // Both public/internal entrypoints participate in one split build per package.
    // Independent bundles would duplicate React contexts, caches and class identity.
    for (const sdk of ['runtime', 'react', 'ui'] as const) {
      const source = resolve(sourceRoot, sdk, 'src');
      const extension = sdk === 'react' ? 'tsx' : 'ts';
      const entrypoints = sdk === 'ui' ? [resolve(source, 'index.ts'), resolve(source, 'lib/utils.ts'), resolve(source, 'components/charts.tsx'), ...(await readdir(resolve(source, 'components/ui'))).filter(name => name.endsWith('.tsx')).map(name => resolve(source, 'components/ui', name))] : [resolve(source, `index.${extension}`), resolve(source, `internal.${extension}`)];
      if (sdk === 'runtime') entrypoints.push(resolve(source, 'preview-project.mjs'), resolve(source, 'view.ts'), resolve(source, 'extension-contracts.ts'), resolve(source, 'connection.ts'));
      const result = await Bun.build({
        entrypoints, root: source, outdir: resolve(stage, sdk, 'dist'),
        target: 'browser', format: 'esm', packages: 'external', splitting: true,
        define: { 'process.env.NODE_ENV': '"production"' },
        naming: { entry: sdk === 'ui' ? '[dir]/[name].mjs' : '[name].mjs', chunk: 'chunk-[hash].mjs', asset: '[name].[ext]' },
        minify: true, sourcemap: 'none',
        plugins: sdk === 'react' ? [{ name: 'shared-sibling-runtime', setup(build) {
          build.onResolve({ filter: /^@dsh-workbench\/runtime(?:\/|$)/ }, ({ path }) => {
            const entry = runtimeExports[path === '@dsh-workbench/runtime' ? '.' : '.' + path.slice('@dsh-workbench/runtime'.length)];
            if (!entry) throw Error(`Unknown runtime SDK entry: ${path}`);
            return { path: entry.import.replace('./src/', '../../runtime/dist/').replace(/\.(tsx?|mjs)$/, '.mjs'), external: true };
          });
        } }] : [],
      });
      if (!result.success) throw new AggregateError(result.logs, `${sdk} SDK compilation failed`);
    }
    // Keep this import external: preview-project is also a public SDK entrypoint,
    // and the runner fingerprints that exact file when evaluating a project.
    const runner = await Bun.build({
      entrypoints: [resolve(sourceRoot, 'runtime/src/preview-runner.mjs')],
      outdir: resolve(stage, 'runtime/dist'), naming: 'preview-runner.mjs',
      target: 'node', format: 'esm', packages: 'external',
      plugins: [{ name: 'external-preview-api', setup(build) {
        build.onResolve({ filter: /^\.\/preview-project\.mjs$/ }, () => ({ path: './preview-project.mjs', external: true }));
      } }],
      minify: true, sourcemap: 'none',
    });
    if (!runner.success) throw new AggregateError(runner.logs, 'Preview SDK runner compilation failed');

    // Emit interfaces rather than distributing implementation TypeScript. Explicit
    // paths also prevent workspace symlinks from selecting a different checkout.
    const declarationRoot = resolve(stage, '.declarations');
    const config = resolve(stage, 'tsconfig.json');
    await writeFile(config, JSON.stringify({
      extends: resolve(root, 'tsconfig.json'),
      compilerOptions: {
        rootDir: sourceRoot, outDir: declarationRoot,
        declaration: true, emitDeclarationOnly: true, noEmit: false, noEmitOnError: true,
        declarationMap: false, sourceMap: false, removeComments: true,
        typeRoots: [resolve(root, 'node_modules/@types')],
        paths: {
          '@dsh-workbench/runtime': [resolve(sourceRoot, 'runtime/src/index.ts')],
          '@dsh-workbench/runtime/internal': [resolve(sourceRoot, 'runtime/src/internal.ts')],
          '@dsh-workbench/runtime/view': [resolve(sourceRoot, 'runtime/src/view.ts')],
          '@dsh-workbench/runtime/preview': [resolve(sourceRoot, 'runtime/src/preview-spec.ts')],
          '@dsh-workbench/react': [resolve(sourceRoot, 'react/src/index.tsx')],
          '@dsh-workbench/react/internal': [resolve(sourceRoot, 'react/src/internal.tsx')],
          '@realiz3r/worka-ui': [resolve(sourceRoot, 'ui/src/index.ts')],
          '@realiz3r/worka-ui/*': [resolve(sourceRoot, 'ui/src/*')],
        },
      },
      include: [resolve(sourceRoot, 'runtime/src/**/*.ts'), resolve(sourceRoot, 'react/src/**/*.ts'), resolve(sourceRoot, 'react/src/**/*.tsx'), resolve(sourceRoot, 'ui/src/**/*.ts'), resolve(sourceRoot, 'ui/src/**/*.tsx')].map(path => path.replaceAll('\\', '/')),
      exclude: [],
    }, null, 2));
    const declarations = Bun.spawn([process.execPath, resolve(root, 'node_modules/typescript/bin/tsc'), '-p', config], {
      cwd: root, stdout: 'inherit', stderr: 'inherit',
    });
    if (await declarations.exited !== 0) throw new Error('SDK declaration compilation failed');
    for (const sdk of ['runtime', 'react', 'ui'] as const) {
      await cp(resolve(declarationRoot, sdk, 'src'), resolve(stage, sdk, 'types'), { recursive: true });
      const manifest = JSON.parse(await readFile(resolve(sourceRoot, sdk, 'package.json'), 'utf8'));
      // Release manifests are generated separately. Development and tests retain
      // the source manifests; packaged notes resolve only compiled JS and types.
      manifest.name = `@realiz3r/worka-${sdk}`;
      if (sdk === 'react' && manifest.peerDependencies?.['@dsh-workbench/runtime']) {
        manifest.peerDependencies['@realiz3r/worka-runtime'] = manifest.peerDependencies['@dsh-workbench/runtime'];
        delete manifest.peerDependencies['@dsh-workbench/runtime'];
      }
      manifest.files = ['dist', 'types'];
      manifest.exports = Object.fromEntries(Object.entries(manifest.exports).map(([name, value]) => {
        if (typeof value === 'string') return [name, value.replace('./src/', './dist/')];
        const entry = value as { types: string; import: string };
        return [name, {
          types: entry.types.replace('./src/', './types/').replace(/\.tsx?$/, '.d.ts'),
          import: entry.import.replace('./src/', './dist/').replace(/\.(tsx?|mjs)$/, '.mjs'),
        }];
      }));
      await writeFile(resolve(stage, sdk, 'package.json'), JSON.stringify(manifest, null, 2) + '\n');
      if (sdk === 'ui' || sdk === 'react') await cp(resolve(sourceRoot, sdk, 'src/styles.css'), resolve(stage, sdk, 'dist/styles.css'));
      if (sdk === 'ui') await cp(resolve(sourceRoot, 'ui/LICENSE.shadcn'), resolve(stage, 'ui/LICENSE.shadcn'));
    }
    async function linkRuntimeDeclarations(directory: string): Promise<void> {
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        const file = resolve(directory, entry.name);
        if (entry.isDirectory()) { await linkRuntimeDeclarations(file); continue; }
        if (!entry.name.endsWith('.d.ts')) continue;
        const text = await readFile(file, 'utf8');
        const linked = text.replace(/(\bfrom\s*|\bimport\s*\(\s*)(["'])@dsh-workbench\/runtime(\/[^"']+)?\2/g, (match, prefix, quote, subpath) => {
          const target = runtimeExports[subpath ? '.' + subpath : '.'];
          if (!target) throw Error(`Unknown runtime declaration: ${subpath}`);
          let path = relative(dirname(file), resolve(stage, 'runtime', target.types.replace('./src/', 'types/'))).replace(/\.tsx?$/, '').split('\\').join('/');
          if (!path.startsWith('.')) path = './' + path;
          return prefix + quote + path + quote;
        });
        if (linked !== text) await writeFile(file, linked);
      }
    }
    await linkRuntimeDeclarations(resolve(stage, 'react/types'));
    // Notes expose only the same public contract subpath as the real Worka peer.
    // This package is a re-export facade, not another runtime implementation.
    const facade = resolve(stage, 'runtime/contracts');
    await cp(resolve(sourceRoot, 'runtime/contracts'), facade, { recursive: true });
    // Shared links keep this facade beside its one compiled runtime. Resolve
    // the sibling directly rather than a second workspace SDK via node_modules.
    await writeFile(resolve(facade, 'extension-contracts.mjs'), "export * from '../dist/extension-contracts.mjs';\n");
    await writeFile(resolve(facade, 'extension-contracts.d.ts'), "export * from '../types/extension-contracts';\n");
    const facadeManifest = JSON.parse(await readFile(resolve(facade, 'package.json'), 'utf8'));
    facadeManifest.version = packageManifest.version;
    await writeFile(resolve(facade, 'package.json'), JSON.stringify(facadeManifest, null, 2) + '\n');

    // TypeScript does not copy input declarations or non-code assets.
    for (const name of await readdir(resolve(sourceRoot, 'runtime/src'))) {
      if (/\.d\.(ts|mts)$/.test(name)) await cp(resolve(sourceRoot, 'runtime/src', name), resolve(stage, 'runtime/types', name));
      if (name.endsWith('.css')) await cp(resolve(sourceRoot, 'runtime/src', name), resolve(stage, 'runtime/dist', name));
    }
    await rm(declarationRoot, { recursive: true, force: true });
    await rm(config);
    await validateSdkOutput(root, output);
    await rm(output, { recursive: true, force: true });
    await rename(stage, output);
    return output;
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

if (import.meta.main) await buildSdk(resolve(import.meta.dir, '..'), process.argv[2]);

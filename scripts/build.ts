import { buildNativeTitle } from './build-native-title';
import { buildSdk } from './build-sdk';
import { buildFeatureTracker } from './build-feature-tracker';
import { buildProviders, copyProviderDeclarations, prepareProviderBuildInputs, freezeProviderPackages } from './build-providers';
import { buildAuthoringTools } from './build-authoring-tools';
import { finalizeCoreBuild } from './protect-javascript';
import { prepareCoreBuildOutput, publishDevelopmentBuild } from './prepare-build-output';
import { dirname, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveDevelopmentNode } from './development-runtime';
import { buildGeneratedCss, buildWeb } from './build-web';
import { buildConversationExtension } from './build-conversation-extension';
import { buildNativeUi } from './build-native-ui';
import { buildFileReferenceExtension } from './build-file-reference-extension';
import { buildSessionControllerExtension } from './build-session-controller-extension';
import { buildSessionHistoryExtensions } from './build-session-history-extensions';
import { buildSessionProjectionCache } from './build-session-projection-cache';
import { publicGitHubHost } from '../src/github-repository';
import { mkdir, cp, readdir, readFile, writeFile } from 'node:fs/promises';
import { nodeBuildOptions, sharedHostContracts } from './build-node';
import packageManifest from '../package.json';

const root = resolve(import.meta.dir, '..');
const output = resolve(process.env.WORKA_BUILD_OUTPUT ?? resolve(root, 'dist'));
const nodeBuild = nodeBuildOptions(root);
const publicClient = process.env.WORKA_APP_EDITION !== 'internal' && process.env.WORKA_PUBLIC_GITHUB_CLIENT_ID
  ? publicGitHubHost(process.env.WORKA_PUBLIC_GITHUB_CLIENT_ID).clientId : undefined;
// Core one-entry bundles share the same output, format and platform contract.
// Packaging, SDK, browser/CSS, native extensions and preview-desk remain
// separate because they generate more than one artifact or require custom steps.
const artifactTable = [
  { phase: "core", entry: "src/runtime/tailwind-helper.ts", output: "tailwind-helper.mjs", format: 'esm', platform: 'node', error: "便笺样式编译器构建失败" },
  { phase: "core", entry: "scripts/build-note-contract.ts", output: "build-note-contract.mjs", format: 'esm', platform: 'node', error: "Note contract compiler failed" },
  { phase: "core", entry: "scripts/validate-note-publication-entry.ts", output: "validate-note-publication.mjs", format: 'esm', platform: 'node', error: "Publication validation helper build failed" },
  { phase: "core", entry: "plugins/workbench-entry.ts", output: "plugin.js", format: 'esm', platform: 'node', error: "插件构建失败" },
  { phase: "extensions", entry: "plugins/bundled.ts", output: "bundled.js", format: 'esm', platform: 'node', error: "Bundled extension build failed" },
  { phase: "extensions", entry: "plugins/session-activity/src/index.ts", output: "session-activity.js", format: 'esm', platform: 'node', error: "Session activity build failed" },
  { phase: "extensions", entry: "plugins/relay-presets.ts", output: "relay-presets.js", format: 'esm', platform: 'node', error: "Relay preset registration build failed" },
  { phase: "extensions", entry: "node_modules/@deepseek-ai/dsh-storage-sqlite/lib/index.js", output: "storage-sqlite.js", format: 'esm', platform: 'node', error: "SQLite storage plugin build failed" },
  { phase: "workers", entry: "src/core/record-worker.ts", output: "record-worker.js", format: 'esm', platform: 'node', error: "Record storage worker build failed" },
  { phase: "workers", entry: "src/core/record-worker-runtime.ts", output: "record-worker-runtime.js", format: 'esm', platform: 'node', error: "Record storage runtime build failed" },
  { phase: "workers", entry: "src/core/execution-worker.ts", output: "execution-worker.js", format: 'esm', platform: 'node', error: "执行存储 worker 构建失败" },
  { phase: "workers", entry: "src/core/execution-worker-runtime.ts", output: "execution-worker-runtime.js", format: 'esm', platform: 'node', error: "执行存储 worker runtime 构建失败" },
  { phase: "workers", entry: "scripts/storage-maintenance.ts", output: "storage-maintenance.js", format: 'esm', platform: 'node', error: "Storage maintenance build failed" },
  { phase: "workers", entry: "src/worker-entry.ts", output: "worker.js", format: 'esm', platform: 'node', error: "后台运行器构建失败" },
  { phase: "workers", entry: "src/connection-worker-entry.ts", output: "connection-worker.js", format: 'esm', platform: 'node', error: "连线脚本运行器构建失败" },
  { phase: "workers", entry: "src/provider-worker-entry.ts", output: "provider-worker.js", format: 'esm', platform: 'node', error: "扩展隔离运行器构建失败" },
  { phase: "host", entry: "src/host.ts", output: "host.js", format: 'esm', platform: 'node', error: "Extension contract build failed" },
  { phase: "host", entry: "sdk/runtime/src/extension-contracts.ts", output: "extension-contracts.js", format: 'esm', platform: 'node', error: "Pure extension contracts build failed" },
  { phase: "host", entry: "src/desktop-extension-publication.ts", output: "desktop-extension-publication.js", format: 'esm', platform: 'node', error: "Desktop backend package helper build failed" },
] as const;

async function buildAllArtifacts(output: string) {
  await Promise.all(artifactTable.map(async artifact => {
    const result = await Bun.build({
      entrypoints: [resolve(root, artifact.entry)], outdir: output, naming: artifact.output,
      ...nodeBuild, target: artifact.platform, format: artifact.format,
      ...(artifact.entry === 'plugins/bundled.ts' ? { plugins: [...nodeBuild.plugins, sharedHostContracts(root)] } : {}),
    });
    if (!result.success) throw new AggregateError(result.logs, artifact.error);
  }));
}

// Private SDK workspaces ship inside the plugin, not as registry dependencies.
// Keep the public provider declarations self-contained in the installed archive.
async function linkSdkDeclarations(output: string, directory: string): Promise<void> {
  for (const entry of await readdir(directory, {withFileTypes:true})) {
    const file = resolve(directory, entry.name);
    if (entry.isDirectory()) await linkSdkDeclarations(output, file);
    else if (entry.name.endsWith('.d.ts')) {
      const source = await readFile(file,'utf8');
      const linked = source.replace(/(["'])@dsh-workbench\/runtime(\/internal)?\1/g, (_match, quote: string, internal?: string) => {
        let target = relative(dirname(file), resolve(output,'types/sdk/runtime/src',internal?'internal':'index')).replaceAll('\\','/');
        if (!target.startsWith('.')) target = './' + target;
        return quote + target + quote;
      });
      if (linked !== source) await writeFile(file, linked);
    }
  }
}

await prepareProviderBuildInputs(root);
const retainDevChunks = output === resolve(root, 'dist') && process.env.WORKA_CLEAN_BUILD !== '1' && !process.env.WORKA_APP_EDITION;
const releaseProtection = !retainDevChunks || process.env.WORKA_PROTECT_JS === '1';
if (retainDevChunks) {
  await publishDevelopmentBuild(root, buildDistribution);
} else {
  await prepareCoreBuildOutput(root, output);
  await buildDistribution(output);
}

async function buildDistribution(output: string, retainedWeb?: string) {
  if (publicClient) await writeFile(resolve(output, 'public-github-client-id.json'), JSON.stringify(publicClient) + '\n');

  await buildGeneratedCss(root);
  const sqlitePackage = resolve(root, 'node_modules/@deepseek-ai/dsh-storage-sqlite');
  const providersReady = buildProviders(root, output);
  const hostTypesReady = (async () => {
    const declarations = Bun.spawn([process.execPath,resolve(root,'node_modules/typescript/bin/tsc'),'-p','tsconfig.host.json','--outDir',resolve(output,'types')],{cwd:root,stdout:'inherit',stderr:'inherit'});
    if (await declarations.exited !== 0) throw new Error('Extension type declarations failed');
    await linkSdkDeclarations(output, resolve(output,'types'));
    // TypeScript does not emit input declaration files; preserve relative dependencies.
    await cp(resolve(root, 'sdk/runtime/src/preview-project.d.mts'), resolve(output, 'types/sdk/runtime/src/preview-project.d.mts'));
    await mkdir(resolve(output, 'types/skills/workbench/scripts'), {recursive:true});
    await cp(resolve(root, 'skills/workbench/scripts/plugin-manifest.d.mts'), resolve(output, 'types/skills/workbench/scripts/plugin-manifest.d.mts'));
  })();

  const results = await Promise.allSettled([
    (async () => {
      await buildWeb(root, output, retainedWeb ?? false, {
        brotliQuality: retainDevChunks ? 4 : undefined,
        skipCssGeneration: true,
      });
      await buildNativeUi(root, output, retainDevChunks);
    })(),
    buildConversationExtension(root, output),
    buildNativeTitle(root, output),
    buildSessionControllerExtension(root, output),
    buildFileReferenceExtension(root, output),
    buildSessionHistoryExtensions(root, output),
    buildSessionProjectionCache(root, output),
    buildAllArtifacts(output),
    (async () => {
      await Promise.all([providersReady, hostTypesReady]);
      await copyProviderDeclarations(output);
    })(),
    (async () => {
      await mkdir(resolve(output, 'third-party'), { recursive: true });
      await Promise.all([
        cp(resolve(sqlitePackage, 'LICENSE'), resolve(output, 'third-party/dsh-storage-sqlite-LICENSE')),
        cp(resolve(root, 'node_modules/react-router/LICENSE.md'), resolve(output, 'third-party/react-router-LICENSE.md')),
      ]);
    })(),
    buildSdk(root, resolve(output, 'sdk')),
    buildFeatureTracker(root, output),
    buildAuthoringTools(root, output, { obfuscate: releaseProtection }),
  ]);
  const failed = results.find(result => result.status === 'rejected');
  if (failed) throw failed.reason;

  await finalizeCoreBuild(output, { obfuscate: releaseProtection });
  {
    const node = resolveDevelopmentNode();
    const entries = ['plugin.js', 'bundled.js', 'host.js', 'session-activity.js', 'relay-presets.js', 'desktop-extension-publication.js']
      .map(name => pathToFileURL(resolve(output, name)).href);
    // Worka's self-imports must resolve against the candidate, even with a
    // previous dist present or on a fresh checkout with no dist at all.
    const selfExports = Object.entries(packageManifest.exports).flatMap(([key, value]) => {
      const target = typeof value === 'string' ? value : 'default' in value ? value.default : undefined;
      return target?.startsWith('./dist/')
        ? [[packageManifest.name + key.slice(1), pathToFileURL(resolve(output, target.slice('./dist/'.length))).href]]
        : [];
    });
    const resolverHook = `data:text/javascript,${encodeURIComponent(
      `import { createRequire, registerHooks } from 'node:module'; import { pathToFileURL } from 'node:url';` +
      `const req = createRequire(${JSON.stringify(resolve(root, 'package.json'))});` +
      `const selfExports = new Map(${JSON.stringify(selfExports)});` +
      `registerHooks({ resolve(spec, ctx, next) { if (selfExports.has(spec)) return next(selfExports.get(spec), ctx); try { return next(spec, ctx); } catch (err) {` +
      `if (!spec.startsWith('.') && !spec.startsWith('/') && !spec.startsWith('file:') && !spec.startsWith('node:') && !spec.startsWith('data:'))` +
      `return { url: pathToFileURL(req.resolve(spec)).href, shortCircuit: true }; throw err; } } });`,
    )}`;
    const verify = Bun.spawnSync([
      node, '--import', resolverHook, '--input-type=module', '-e',
      `for (const url of ${JSON.stringify(entries)}) await import(url);`,
    ], { cwd: root, stdout: 'pipe', stderr: 'pipe' });
    if (verify.exitCode !== 0) {
      throw new Error(`Node ESM host bundle verification failed:\n${verify.stderr.toString('utf8')}`);
    }
  }
  await freezeProviderPackages(output);

  // Official desktops ship runnable assets; importing never installs packages.
  await (await import('./build-official')).buildOfficial(
    root,
    output,
    undefined,
    retainDevChunks ? { cacheDirectory: resolve(root, '.tmp/official-build-cache') } : {},
  );
}
console.log('Built workbench plugin and browser assets.');

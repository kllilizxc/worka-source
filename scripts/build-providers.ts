import {cp, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import type {BunPlugin} from 'bun';
import {ensureBundledRuntimeArchive, prepareRuntimeArchive} from '../providers/wechat/runtime/verify-release.mjs';
import {prepareDesktopExtension, readDesktopExtension, type DesktopExtensionPublication} from '../src/desktop-extension-publication';

export const bundledProviderNames = ['wechat'] as const;
/** Acquire pinned binary inputs before the core build clears its previous dist. */
export async function prepareProviderBuildInputs(root: string) {
  await prepareRuntimeArchive(resolve(root,'providers/wechat/runtime'),{cacheDirectory:resolve(root,'.tmp/wechat-runtime-cache')});
}
export const providerCapabilities = {wechat: ['worka-wechat']} as const;
/** Provider bundles must use the package's public host entry, never Worka's private source alias. */
const publicHostBoundary: BunPlugin = {name:'public-worka-host-boundary',setup(build) {
  build.onResolve({filter:/^@realiz3r\/worka\/host$/}, args => ({path:args.path,external:true}));
}};
/** Distribution imports compiled independent packages; core never acquires their implementations. */
export const independentProviders: BunPlugin = {name:'independent-bundled-providers',setup(build) {
  build.onResolve({filter:/^\.\.\/providers\/wechat\/index(?:\.ts)?$/}, args => {
    const name = args.path.split('/')[2]!;
    return {path:name,namespace:'worka-provider-entry'};
  });
  // Bun 1.3.11 preserves the original specifier when onResolve both rewrites
  // its path and marks it external. A virtual re-export gives the external
  // package self-export its own specifier, with no source path in the archive.
  build.onLoad({filter:/^wechat$/,namespace:'worka-provider-entry'}, args => ({
    contents:`export {registerWeChatProvider} from '@realiz3r/worka/providers/${args.path}';`,loader:'js',
  }));
}};
export async function buildProviders(root: string, output: string, standalone = false) {
  for (const name of bundledProviderNames) {
    const source = resolve(root,'providers',name), target = resolve(output,'providers',name);
    await mkdir(target,{recursive:true});
    const result = await Bun.build({entrypoints:[resolve(source,'index.ts')],outdir:target,naming:'index.js',target:'node',packages:'external',external:['@realiz3r/worka/host'],plugins:[publicHostBoundary],minify:true,sourcemap:'none'});
    if (!result.success) throw new AggregateError(result.logs,`${name} provider build failed`);
    const manifest = JSON.parse(await readFile(resolve(source,'package.json'),'utf8'));
    const {scripts:_scripts,devDependencies:_development,...published} = manifest;
    const files = ['index.js','**/*.d.ts'];
    for (const entry of await readdir(source,{withFileTypes:true})) {
      if (entry.isFile() && (/^(?:README|LICENSE|NOTICE)(?:\.|$)/i.test(entry.name) || entry.name === 'cordis.patch.yml')) {
        await cp(resolve(source,entry.name),resolve(target,entry.name));
        files.push(entry.name);
      }
      if (entry.isDirectory() && ['runtime','bridge'].includes(entry.name)) {
        await cp(resolve(source,entry.name),resolve(target,entry.name),{recursive:true});
        files.push(entry.name);
      }
    }
    if (name === 'wechat') await ensureBundledRuntimeArchive(resolve(target,'runtime'),{cacheDirectory:resolve(root,'.tmp/wechat-runtime-cache')});
    // Runtime JavaScript remains an executable asset with its relative JSON/bridge locations intact.
    if (name === 'wechat') for (const entry of ['install.mjs','bundle.mjs']) {
      const built = await Bun.build({entrypoints:[resolve(source,'runtime',entry)],outdir:resolve(target,'runtime'),naming:entry,target:'node',packages:'external',minify:true,sourcemap:'none'});
      if (!built.success) throw new AggregateError(built.logs,`${name} runtime asset build failed`);
    }
    // Keep Worka's package scope during the build. freezeProviderPackages later
    // freezes ordinary package manifests for the managed host-peer installer.
    // A standalone build emits that ordinary manifest directly.
    // Its files list describes this relocated layout, not the source's dist/.
    await writeFile(resolve(target,standalone ? 'package.json' : 'provider-package.json'),JSON.stringify({...published,files,main:'./index.js',types:'./index.d.ts',exports:{'.':{types:'./index.d.ts',default:'./index.js'},'./package.json':'./package.json'}},null,2)+'\n');
  }
}
export async function copyProviderDeclarations(output: string) {
  for (const name of bundledProviderNames) await cp(resolve(output,'types/providers',name),resolve(output,'providers',name),{recursive:true});
}

/** Finalize only after declarations and JavaScript protection: the receipt binds the final release bytes. */
export async function freezeProviderPackages(output: string): Promise<Array<DesktopExtensionPublication & { directory: string }>> {
  const providers: Array<DesktopExtensionPublication & { directory: string }> = [];
  for (const name of bundledProviderNames) {
    const directory = resolve(output, 'providers', name);
    try { await rename(resolve(directory, 'provider-package.json'), resolve(directory, 'package.json')); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    const staging = await mkdtemp(resolve(output, '.provider-publication-'));
    try {
      await prepareDesktopExtension(directory, staging, {entry: 'index.js', capabilities: [...providerCapabilities[name]]});
      const receipt = await readDesktopExtension(staging);
      await rm(directory, {recursive: true});
      await rename(staging, directory);
      providers.push({ ...receipt, directory: `providers/${name}` });
    } finally { await rm(staging, {recursive: true, force: true}); }
  }
  return providers;
}

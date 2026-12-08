import { createRequire } from 'node:module';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, symlink } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import semver from 'semver';
import { command } from './sources';

async function packageRoot(require: NodeRequire, name: string) {
  let entry: string;
  try { entry = require.resolve(`${name}/package.json`); }
  catch { entry = require.resolve(name); }
  let root = dirname(entry);
  while (true) {
    try {
      const manifest = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'));
      if (manifest.name === name) return await realpath(root);
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    if (dirname(root) === root) throw new Error(`无法定位已加载的宿主组件：${name}`);
    root = dirname(root);
  }
}

/** Startup rebinds host peers to the package actually loaded by this user, including after moving/replacing the App. */
export async function bindPluginRuntimePeers(directory: string, workaRoot: string, previousDirectory = directory) {
  const manifest = JSON.parse(await readFile(resolve(directory, 'package.json'), 'utf8'));
  if (manifest.engines?.node && !semver.satisfies(process.versions.node, manifest.engines.node)) throw new Error('插件需要不同的 Node 运行环境');
  const oldRequire = createRequire(resolve(previousDirectory, 'package.json'));
  const hostRequire = createRequire(resolve(workaRoot, 'package.json'));
  for (const [name, range] of Object.entries(manifest.peerDependencies ?? {})) {
    let source: string;
    try { source = name === '@realiz3r/worka' ? await realpath(workaRoot) : await packageRoot(name.startsWith('@deepseek-ai/') ? hostRequire : oldRequire, name); }
    catch (error) { if (manifest.peerDependenciesMeta?.[name]?.optional) continue; throw error; }
    const peer = JSON.parse(await readFile(resolve(source, 'package.json'), 'utf8'));
    if (!semver.satisfies(peer.version, String(range))) throw new Error(`插件与 ${name} ${peer.version} 不兼容`);
    const link = resolve(directory, 'node_modules', name);
    if (source === link) continue;
    await mkdir(dirname(link), { recursive: true });
    await rm(link, { recursive: true, force: true });
    await symlink(source, link, 'junction');
  }
}

/** Freeze package files and its prepared dependencies without touching the live profile. */
export async function stagePluginRuntime(input: {
  dataRoot: string; sourceDirectory: string; previousDirectory: string; packageName: string;
  workaRoot: string;
  artifact?: { archive: string; integrity: string };
}, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const root = resolve(input.dataRoot, 'updates/plugin-runtimes');
  await mkdir(root, { recursive: true });
  const staging = await mkdtemp(resolve(root, 'generation-'));
  try {
    const cache = resolve(staging, 'npm-cache');
    const localOnly = ['--offline', '--no-update-notifier', `--cache=${cache}`];
    let artifact = input.artifact;
    if (!artifact) {
      const packed = JSON.parse(await command('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', staging, ...localOnly], input.sourceDirectory, signal))[0];
      const archive = resolve(staging, packed.filename);
      if (dirname(archive) !== staging) throw new Error('无效插件制品路径');
      artifact = { archive, integrity: packed.integrity };
    }
    const { archive, integrity } = artifact;
    const bytes = await readFile(archive);
    const [algorithm, digest] = integrity.split('-', 2);
    if (!['sha512', 'sha256'].includes(algorithm!) || createHash(algorithm!).update(bytes).digest('base64') !== digest) throw new Error('插件制品完整性校验失败');
    const files = (await command('tar', ['-tzf', archive], undefined, signal)).split('\n');
    if (files.some(path => !path.startsWith('package/') || path.split('/').includes('..'))) throw new Error('插件制品包含无效路径');
    const directory = resolve(staging, 'package');
    await mkdir(directory);
    await command('tar', ['-xzf', archive, '-C', directory, '--strip-components=1'], undefined, signal);
    const manifest = JSON.parse(await readFile(resolve(directory, 'package.json'), 'utf8'));
    const publication = JSON.parse(await readFile(resolve(directory, 'worka.json'), 'utf8'));
    const { pluginManifest } = await import('../../skills/workbench/scripts/plugin-manifest.mjs');
    const spec = pluginManifest(publication);
    if (manifest.name !== input.packageName || spec.backend?.packageName !== input.packageName) throw new Error('新版后台包身份与运行插件不一致');
    const hostPackage = (name: string) => name === '@realiz3r/worka' || name.startsWith('@deepseek-ai/');
    if (Object.keys({ ...manifest.dependencies, ...manifest.optionalDependencies }).some(hostPackage)) throw new Error('宿主组件必须声明为 peerDependencies，不能安装另一份运行时');
    if (Object.keys({ ...manifest.dependencies, ...manifest.optionalDependencies }).length) {
      // The fixed checkout was already installed and built using its reviewed lockfile.
      await cp(resolve(input.sourceDirectory, 'node_modules'), resolve(directory, 'node_modules'), { recursive: true, verbatimSymlinks: true });
    }
    await bindPluginRuntimePeers(directory, input.workaRoot, input.previousDirectory);
    signal?.throwIfAborted();
    await rm(cache, { recursive: true, force: true });
    return { directory, capabilities: spec.capabilities ?? [], integrity };
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  }
}

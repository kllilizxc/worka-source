/** Prepare a checkout-backed Desktop runtime, then use Desktop's own initializer. */
import { copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { initializeInstance } from '../apps/desktop/src/instance';
import { CORE_PACKAGES } from '../apps/desktop/src/policy';
import { cachePublicRuntimeArchives, planPublicRuntimeArchives } from '../apps/desktop/scripts/public-runtime-archives.mjs';
import { assertAgentPluginCompatibility } from '../apps/desktop/scripts/runtime-plugin-compatibility.mjs';
import { nativeStockAgent } from '../apps/desktop/scripts/native-stock-agent';
import { resolveOptionalRuntimePackages, writeAgentRuntimeManifest, writeOptionalPackageHelper, type RuntimePackageLock } from '../apps/desktop/scripts/runtime-launchers';
import { AgentRuntimes, type AgentSpec } from '../apps/desktop/src/agent-runtimes';
import { extractPersonaArchive } from './persona-archive';
import { resolveDevelopmentNode } from './development-runtime';

export async function preparePersonaRuntimeManifest(checkout: string, runtime: string, lock: RuntimePackageLock) {
  await writeOptionalPackageHelper(runtime);
  const windows = process.platform === 'win32';
  const source = JSON.parse(readFileSync(join(checkout, 'apps/desktop/runtime', windows ? 'agents-win32-x64.json' : 'agents.json'), 'utf8'));
  const agents = (process.platform === 'darwin' || windows)
    ? source.agents.map((agent: AgentSpec) => nativeStockAgent(agent, windows ? 'win32' : 'darwin'))
    : source.agents;
  const codex = agents.find((agent: AgentSpec) => agent.provider === 'relay-codex');
  if (codex?.version === 'latest') {
    delete codex.resolved;
    delete codex.integrity;
  } else {
    const locked = codex && lock.packages?.[`node_modules/${codex.package}`];
    if (!locked || locked.version !== codex.version || !locked.resolved || !locked.integrity
      || (locked.os && !locked.os.includes(process.platform)) || (locked.cpu && !locked.cpu.includes(process.arch)))
      throw new Error('The persona Desktop Codex runtime must match the platform pin in the runtime lock');
    Object.assign(codex, { resolved: locked.resolved, integrity: locked.integrity });
  }
  const optionalPackages = resolveOptionalRuntimePackages(source.optionalPackages ?? [], lock);
  await writeAgentRuntimeManifest(runtime, { agents, optionalPackages });
}

function link(path: string, target: string) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  try {
    const existing = lstatSync(path);
    if (!existing.isSymbolicLink()) throw new Error(`Expected an instance-owned link at ${path}`);
    if (realpathSync(path) === realpathSync(target)) return;
    rmSync(path);
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  symlinkSync(target, path, statSync(target).isDirectory() ? 'dir' : 'file');
}
function packageDir(require: NodeRequire, name: string): string {
  try { return dirname(require.resolve(`${name}/package.json`)); }
  catch {
    let path = dirname(require.resolve(name));
    while (!existsSync(join(path, 'package.json'))) {
      const next = dirname(path); if (next === path) throw new Error(`Cannot locate package ${name}`); path = next;
    }
    return path;
  }
}

/** Relay peers must resolve to the host's exact native packages. */
export function linkDesktopPeers(plugin: string, dsh: string, checkout: string, names: string[]) {
  const hostRequire = createRequire(dsh), localRequire = createRequire(join(checkout, 'package.json'));
  const modules = join(plugin, 'node_modules');
  if (existsSync(modules) && lstatSync(modules).isSymbolicLink()) throw new Error(`Provider directory must not be a symlink: ${modules}`);
  mkdirSync(modules, { recursive: true, mode: 0o700 });
  for (const name of names) {
    const parent = dirname(join(modules, name));
    if (existsSync(parent) && lstatSync(parent).isSymbolicLink()) throw new Error(`Provider directory must not be a symlink: ${parent}`);
    let target: string; try { target = packageDir(hostRequire, name); } catch { target = packageDir(localRequire, name); }
    link(join(modules, name), target);
  }
}

export async function preparePersonaDesktop(checkout: string, instance: string, dsh: string, bun: string) {
  const desktopRoot = join(instance, 'desktop'), runtime = join(instance, 'runtime/desktop'), home = join(instance, 'dsh-home');
  mkdirSync(desktopRoot, { recursive: true, mode: 0o700 });
  mkdirSync(runtime, { recursive: true, mode: 0o700 });
  mkdirSync(join(instance, 'data'), { recursive: true, mode: 0o700 });
  mkdirSync(join(instance, 'data/desktop-sources'), { recursive: true, mode: 0o700 });
  mkdirSync(join(instance, 'workspace'), { recursive: true, mode: 0o700 });
  link(join(desktopRoot, 'dsh'), home);
  // Desktop keeps imported desktop sources outside its Worka data directory;
  // point that root into the snapshot-owned data tree.
  link(join(desktopRoot, 'desktops'), join(instance, 'data/desktop-sources'));
  link(join(home, 'workbench'), join(instance, 'data'));
  const hostRequire = createRequire(dsh), localRequire = createRequire(join(checkout, 'package.json'));
  const dshPackage = packageDir(hostRequire, '@deepseek-ai/dsh');
  link(join(runtime, 'node_modules/@deepseek-ai/dsh'), dshPackage);
  link(join(runtime, 'node_modules/@realiz3r/worka'), checkout);
  link(join(runtime, 'worka'), checkout);
  // Desktop's bootstrap loads DSH services and Worka peers from the runtime.
  const worka = JSON.parse(readFileSync(join(checkout, 'package.json'), 'utf8'));
  const peers = new Set(['@deepseek-ai/dsh-app-boot', ...Object.keys(worka.peerDependencies ?? {}).filter(name => name.startsWith('@deepseek-ai/'))]);
  for (const name of peers) {
    let target: string;
    try { target = packageDir(hostRequire, name); } catch { target = packageDir(localRequire, name); }
    link(join(runtime, 'node_modules', name), target);
  }
  mkdirSync(join(runtime, 'bin'), { recursive: true });
  link(join(runtime, 'bin/bun'), bun);
  link(join(runtime, 'bin/node'), resolveDevelopmentNode());
  const lock = JSON.parse(readFileSync(join(checkout, 'apps/desktop/runtime/package-lock.json'), 'utf8'));
  const plan = planPublicRuntimeArchives(lock).filter(row => ['relay-dsh-plugin-codex', 'relay-dsh-plugin-claude'].includes(row.name));
  if (plan.length !== 2) throw new Error('Desktop runtime lock does not contain both Relay packages');
  const archives = await cachePublicRuntimeArchives(plan, join(instance, 'runtime/provider-cache'));
  for (const archive of archives) {
    await assertAgentPluginCompatibility(dirname(dirname(dsh)), { package: archive.name, version: archive.version }, archive.cachePath);
    const lockedPlugin = join(instance, 'runtime', `relay-${archive.sha256}`);
    await extractPersonaArchive(archive.cachePath, lockedPlugin, archive.sha256);
    let plugin = lockedPlugin;
    // Explicit disposable verification override; all other provider files and
    // peer links still come from the locked Desktop package.
    if (archive.name === 'relay-dsh-plugin-codex' && process.env.WORKA_PERSONA_RELAY_CODEX_HOST) {
      const local = realpathSync(process.env.WORKA_PERSONA_RELAY_CODEX_HOST);
      if (!statSync(local).isFile()) throw new Error('Local Relay host must be a file');
      const hash = createHash('sha256').update(readFileSync(local)).digest('hex');
      plugin = join(instance, 'runtime', `relay-local-${archive.sha256}-${hash}`);
      if (!existsSync(plugin)) cpSync(lockedPlugin, plugin, { recursive: true });
      copyFileSync(local, join(plugin, 'lib/host-plugin.js'));
    }
    const deps = archive.name === 'relay-dsh-plugin-codex' ? ['@deepseek-ai/schemastery', '@deepseek-ai/cosmokit', '@deepseek-ai/dsh-llm', '@deepseek-ai/dsh-session']
      : ['@deepseek-ai/dsh-llm', '@deepseek-ai/dsh-session', 'zod', 'sharp'];
    linkDesktopPeers(plugin, dsh, checkout, deps);
    link(join(runtime, 'node_modules', archive.name), plugin);
    if (archive.name === 'relay-dsh-plugin-codex') link(join(runtime, 'node_modules/relay-dsh-plugin-session-import'), join(plugin, 'node_modules/relay-dsh-plugin-session-import'));
  }
  writeFileSync(join(runtime, 'release.json'), JSON.stringify({ version: worka.version, dataVersion: worka.workaDesktop.dataVersion, edition: 'external' }), { mode: 0o600 });
  await preparePersonaRuntimeManifest(checkout, runtime, lock);
  await new AgentRuntimes(desktopRoot, runtime).install('relay-codex');
  const initialized = await initializeInstance(desktopRoot, runtime, join(instance, 'workspace'));
  const manifest = JSON.parse(readFileSync(join(initialized.profile, 'package.json'), 'utf8'));
  if (CORE_PACKAGES.slice(1).some(name => !manifest.dsh?.profile?.bundles?.includes(name)))
    throw new Error('Persona profile predates Desktop composition; restore a snapshot into a fresh instance directory');
  // The common importer is nested in the locked Relay package in the checkout
  // runtime; expose it to the profile the same way Desktop links core plugins.
  link(join(initialized.profile, 'node_modules/relay-dsh-plugin-session-import'), join(runtime, 'node_modules/relay-dsh-plugin-session-import'));
  return { ...initialized, runtime };
}

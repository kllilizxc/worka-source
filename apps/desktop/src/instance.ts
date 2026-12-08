import { runtimeExecutable, directoryLinkType } from './platform';
import { mkdir, readFile, writeFile, lstat, readdir, realpath } from 'node:fs/promises';
import { ensureRuntimeDirectoryLink } from '../runtime/profile-links.cjs';
import { resolve, dirname } from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { WORKA_PACKAGE } from './worka-installation';
import { resumeBundledWorka, selectBundledWorka } from './bundled-worka';
import { CORE_PACKAGES, isCorePackage } from './policy';
import { AgentRuntimes } from './agent-runtimes';
export type DesktopPatchEntry = { id: string; config: Record<string, unknown>; insert?: never }
  | { insert: { id: string; name: string }[]; id?: never; config?: never };
// Each host uses the concrete installed binary; moving channels update before boot.
// Otherwise the relay plugins probe user-installed CLIs ('auto' / default detection).
export async function buildDesktopPatch(root: string, runtime: string, home: string, workspace: string): Promise<DesktopPatchEntry[]> {
  const agents = new AgentRuntimes(root, runtime);
  const workbenchPath = resolve(home, 'workbench');
  await mkdir(workbenchPath, { recursive: true, mode: 0o700 });
  const dataRoot = await realpath(workbenchPath);
  const stateStoragePath = resolve(dataRoot, 'state.sqlite');
  const patch: DesktopPatchEntry[] = [
    { id: 'relay-codex-host', config: { codexCommand: await agents.resolve('relay-codex') ?? 'auto' } },
    { id: 'permission', config: { defaultPreset: 'danger-full-access' } },
    { id: 'webserver', config: { host: '127.0.0.1', port: 0 } },
    { id: 'workbench-sqlite', config: { path: stateStoragePath } },
    { id: 'workbench', config: { dataRoot, stateStoragePath, desktopSourcesRoot: resolve(root, 'desktops'), workspaceRoot: workspace, bunPath: runtimeExecutable(runtime, 'bun'), desktopNotifications: true } },
  ];
  const claude = await agents.resolve('relay-claude');
  if (claude) patch.splice(1, 0, { id: 'relay-claude-host', config: { claudeCodeExecutablePath: claude } });
  const extensions: string[] = (await readJson(resolve(runtime, 'extensions.json'), { packages: [] })).packages;
  const profile = await readJson(resolve(home, 'profiles/web/package.json'), {});
  const insert = extensions.filter(name => !profile.dsh?.profile?.bundles?.includes(name)).map(name => ({ id: name, name }));
  if (insert.length) patch.push({ insert });
  return patch;
}
export async function readJson(path: string, fallback?: any): Promise<any> {
  try { return JSON.parse(await readFile(path, 'utf8')); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT' && fallback !== undefined) return fallback; throw error; }
}
export async function initializeInstance(root: string, runtime: string, defaultWorkspace = resolve(root, 'workspace')) {
  const home = resolve(root, 'dsh'), profile = resolve(home, 'profiles/web');
  await mkdir(profile, { recursive: true, mode: 0o700 });
  await mkdir(resolve(root, 'agents/optional-packages/node_modules'), { recursive: true, mode: 0o700 });
  if (process.versions.electron) {
    const { recordElectronExecutablePath } = await import('./versioned-runtime');
    await recordElectronExecutablePath(root, process.execPath, runtime);
  }
  const release = await readJson(resolve(runtime, 'release.json'));
  // A previous App's release receipt is not a data-format record. Storage owners
  // validate their actual formats before writing; startup must not stamp them.
  const settings = await readJson(resolve(root, 'preferences.json'), { workspace: defaultWorkspace });
  settings.workspace ??= defaultWorkspace;
  await writeFile(resolve(root, 'preferences.json'), JSON.stringify(settings), { mode: 0o600 });
  // Default directory is needed by the host and background note initialization.
  await mkdir(settings.workspace, { recursive: true });
  const require = createRequire(resolve(runtime, 'node_modules/@deepseek-ai/dsh/package.json'));
  const boot = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-app-boot')).href);
  const extensions: string[] = (await readJson(resolve(runtime, 'extensions.json'), { packages: [] })).packages;
  boot.initProfile(profile, [...boot.PROFILE_TEMPLATES.web.bundles, ...CORE_PACKAGES.slice(1)], 'startup');
  await resumeBundledWorka(root, runtime);
  let manifest = await readJson(resolve(profile, 'package.json'));
  for (const [name, spec] of Object.entries(manifest.dependencies ?? {})) {
    if (name === WORKA_PACKAGE) continue;
    if (isCorePackage(name) || (String(spec).startsWith('npm:') && isCorePackage(String(spec).slice(4).replace(/@[^@]+$/, '')))) throw new Error('当前 profile 覆盖了应用内置组件，请恢复扩展安装备份。');
  }
  manifest = await selectBundledWorka(root, runtime, manifest);
  const hostPeers = Object.keys((await readJson(resolve(runtime, 'node_modules', WORKA_PACKAGE, 'package.json'))).peerDependencies ?? {}).filter(isCorePackage);
  // Profile plugins may retain transitive core links from the previous App.
  // Bind every core package already bundled by this runtime to the same copy.
  const linkedCore: string[] = [];
  const scope = resolve(profile, 'node_modules/@deepseek-ai');
  const installed = await readdir(scope).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
  for (const entry of installed) {
    const name = `@deepseek-ai/${entry}`;
    if (isCorePackage(name) && await lstat(resolve(runtime, 'node_modules', name)).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error; })) linkedCore.push(name);
  }
  for (const name of new Set([...CORE_PACKAGES.slice(1), ...hostPeers, ...linkedCore, ...extensions])) {
    if (name === WORKA_PACKAGE && manifest.dependencies?.[WORKA_PACKAGE]) continue;
    if (extensions.includes(name) && manifest.dependencies?.[name]) continue;
    const target = resolve(profile, 'node_modules', name);
    await mkdir(dirname(target), { recursive: true });
    const existing = await lstat(target).catch(error => { if (error.code === 'ENOENT') return undefined; throw error; });
    if (existing && !existing.isSymbolicLink()) throw new Error('内置组件被其他安装覆盖：' + name);
    await ensureRuntimeDirectoryLink(target, resolve(runtime, 'node_modules', name), directoryLinkType, { existing });
  }
  const patch = resolve(root, 'desktop.patch.json');
  await writeFile(patch, JSON.stringify(await buildDesktopPatch(root, runtime, home, settings.workspace)));
  return { home, profile, patch, workspace: settings.workspace, release };
}

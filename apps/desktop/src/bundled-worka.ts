import { directoryLinkType } from './platform';
import { mkdir, readFile, writeFile, rename, rm, lstat, symlink, realpath } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { DesktopCompatibilityError } from '../../../src/updates/desktop-compatibility';
import { validateWorka, WORKA_PACKAGE } from './worka-installation';

type Transition = { id: string; version: string; dataVersion: number; source: string; before: string; after: string; lockBefore?: string; lockAfter?: string };
const present = (path: string) => lstat(path).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error; });
async function atomic(path: string, value: string) {
  await writeFile(path + '.tmp', value, { mode: 0o600 }); await rename(path + '.tmp', path);
}

/** Finish a stopped-host selection change before consulting the profile again. */
export async function resumeBundledWorka(root: string, runtime: string) {
  const journal = resolve(root, 'worka-bundle-transition.json');
  if (!await present(journal)) return;
  const state: Transition = JSON.parse(await readFile(journal, 'utf8'));
  if (!/^[a-f0-9-]{36}$/.test(state.id)) throw new Error('无效 Worka 切换记录');
  const profile = resolve(root, 'dsh/profiles/web'), manifest = resolve(profile, 'package.json');
  const current = await readFile(manifest, 'utf8');
  if (current !== state.before && current !== state.after) throw new Error('Worka 切换期间安装清单已被修改，恢复材料已保留。');
  const lock = resolve(profile, 'pnpm-lock.yaml');
  if (state.lockBefore !== undefined) {
    const value = await readFile(lock, 'utf8');
    if (value !== state.lockBefore && value !== state.lockAfter) throw new Error('Worka 切换期间依赖锁已被修改，恢复材料已保留。');
  }
  const bundled = await validateWorka(resolve(runtime, 'node_modules', WORKA_PACKAGE), runtime);
  const semver = createRequire(resolve(runtime, 'node_modules/@realiz3r/worka/package.json'))('semver');
  if (!semver.gte(bundled.version, state.version) || bundled.workaDesktop.dataVersion !== state.dataVersion) throw new Error('App 与中断的 Worka 切换版本不匹配，恢复材料已保留。');
  const backup = resolve(root, 'worka-bundle-backups', state.id), installed = resolve(profile, 'node_modules', WORKA_PACKAGE);
  const saved = resolve(backup, 'worka'), savedLink = resolve(backup, 'worka.tmp');
  if (!await present(saved)) {
    // A replacement link is staged before removing the old link. Recover that
    // link first if the process stopped between unlink and rename.
    await rename(await present(savedLink) ? savedLink : installed, saved);
  }
  // Moving a relative profile link changes its resolution base. Keep the saved
  // link usable while leaving the original source directory untouched.
  if ((await lstat(saved)).isSymbolicLink()) {
    const source = await realpath(saved).catch(error => { if (error.code === 'ENOENT') return undefined; throw error; });
    if (source !== state.source) {
      await rm(savedLink, { force: true }); await symlink(state.source, savedLink, directoryLinkType);
      // Windows cannot rename over an existing directory junction.
      await rm(saved, { force: true }); await rename(savedLink, saved);
    }
  }
  const target = resolve(runtime, 'node_modules', WORKA_PACKAGE);
  if (await present(installed)) {
    if (!(await lstat(installed)).isSymbolicLink() || await realpath(installed) !== await realpath(target)) throw new Error('Worka 切换期间安装目录已被修改，恢复材料已保留。');
  } else {
    const pending = resolve(dirname(installed), '.worka-bundled');
    await rm(pending, { force: true }); await symlink(target, pending, directoryLinkType);
    await rename(pending, installed);
  }
  await atomic(manifest, state.after);
  if (state.lockAfter !== undefined) await atomic(lock, state.lockAfter);
  await rm(journal);
}

/** Select the bundled release over same-generation overlays, including compatible old previews. */
export async function selectBundledWorka(root: string, runtime: string, manifest: any) {
  if (!manifest.dependencies?.[WORKA_PACKAGE]) return manifest;
  const profile = resolve(root, 'dsh/profiles/web'), installed = resolve(profile, 'node_modules', WORKA_PACKAGE);
  const previous = JSON.parse(await readFile(resolve(installed, 'package.json'), 'utf8'));
  let incompatibility: DesktopCompatibilityError | undefined;
  try { await validateWorka(installed, runtime); }
  catch (error) {
    if (!(error instanceof DesktopCompatibilityError) || error.component !== 'host') throw error;
    incompatibility = error;
  }
  const bundled = await validateWorka(resolve(runtime, 'node_modules', WORKA_PACKAGE), runtime);
  const require = createRequire(resolve(runtime, 'node_modules/@realiz3r/worka/package.json')), semver = require('semver');
  if (!semver.valid(previous.version) || !semver.gte(bundled.version, previous.version)
    || previous.workaDesktop?.protocolVersion !== bundled.workaDesktop.protocolVersion
    || previous.workaDesktop?.dataVersion !== bundled.workaDesktop.dataVersion) {
    if (incompatibility) throw incompatibility;
    return manifest;
  }
  const before = await readFile(resolve(profile, 'package.json'), 'utf8');
  const selected = JSON.parse(before); delete selected.dependencies[WORKA_PACKAGE];
  const state: Transition = { id: randomUUID(), version: bundled.version, dataVersion: bundled.workaDesktop.dataVersion, source: await realpath(installed), before, after: JSON.stringify(selected, null, 2) + '\n' };
  const backup = resolve(root, 'worka-bundle-backups', state.id);
  await mkdir(backup, { recursive: true, mode: 0o700 });
  await writeFile(resolve(backup, 'package.json'), before, { mode: 0o600 });
  const lock = resolve(profile, 'pnpm-lock.yaml');
  if (await present(lock)) {
    state.lockBefore = await readFile(lock, 'utf8');
    const yaml = require('yaml'), parsed = yaml.parse(state.lockBefore);
    if (parsed.importers?.['.']?.dependencies) delete parsed.importers['.'].dependencies[WORKA_PACKAGE];
    state.lockAfter = yaml.stringify(parsed);
    await writeFile(resolve(backup, 'pnpm-lock.yaml'), state.lockBefore, { mode: 0o600 });
  }
  await writeFile(resolve(backup, 'selection.json'), JSON.stringify({ previousVersion: previous.version, bundledVersion: bundled.version, originalDirectory: installed, originalSource: state.source }, null, 2) + '\n', { mode: 0o600 });
  await atomic(resolve(root, 'worka-bundle-transition.json'), JSON.stringify(state));
  await resumeBundledWorka(root, runtime);
  return selected;
}

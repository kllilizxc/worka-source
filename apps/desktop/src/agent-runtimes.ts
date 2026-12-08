import { runtimeNodeExecutable, runtimeEnvironment } from './platform';
import { constants, createWriteStream, existsSync } from 'node:fs';
import { access, chmod, copyFile, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { basename, dirname, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { withDetachedRuntimeLinks } from './profile-package-operation';

export interface AgentSpec {
  provider: string; name: string; package: string; version: string;
  releasePackage?: string;
  kind?: 'binary' | 'plugin';
  binary?: string; archive?: string; configProbe?: string;
  configDefaults?: string; configDefaultsIntegrity?: string;
  settingsSection?: string;
  sizeMB: number; loginProbe?: string[]; resolved?: string; integrity?: string;
}
export interface AgentStatus {
  provider: string; name: string; kind: 'binary' | 'plugin'; sizeMB: number;
  installed: boolean; outdated: boolean; configured?: boolean; configProbe?: string; bundledConfig?: boolean; settingsSection?: string; version?: string; path?: string;
}
type Progress = (percent: number) => void;

async function readJson(path: string, fallback?: any): Promise<any> {
  try { return JSON.parse(await readFile(path, 'utf8')); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT' && fallback !== undefined) return fallback; throw error; }
}
async function atomic(path: string, value: unknown) {
  await writeFile(path + '.tmp', JSON.stringify(value), { mode: 0o600 });
  await rename(path + '.tmp', path);
}
async function executable(path: string): Promise<boolean> {
  try { if (!(await stat(path)).isFile()) return false; await access(path, constants.X_OK); return true; } catch { return false; }
}
export function verifyIntegrity(bytes: Uint8Array, integrity: string) {
  const dash = integrity.indexOf('-');
  const algorithm = integrity.slice(0, dash), expected = integrity.slice(dash + 1);
  if (algorithm !== 'sha512' && algorithm !== 'sha256') throw new Error(`不支持的完整性算法：${algorithm}`);
  if (createHash(algorithm).update(bytes).digest('base64') !== expected) throw new Error('Agent 运行时完整性校验失败，请重新下载');
}
function stagedPluginFilename(spec: AgentSpec): string {
  if (spec.archive) return basename(spec.archive);
  if (!spec.resolved) throw new Error(`Agent 插件 ${spec.package} 缺少下载地址`);
  const parsed = new URL(spec.resolved);
  if (parsed.protocol !== 'https:') throw new Error('Agent 下载源必须是 https');
  const name = basename(parsed.pathname);
  if (!name || name === '.' || name === '..' || !name.endsWith('.tgz')) {
    throw new Error(`Agent 插件 ${spec.package} 下载文件名无效`);
  }
  return name;
}
// The lock records the tarball under the publishing package's path (e.g. @openai/codex
// hosts codex-<version>-darwin-arm64.tgz), so keep the resolved pathname and only swap origin.
export function tarballUrl(spec: AgentSpec, registry: string): string {
  const base = new URL(registry);
  if (base.protocol !== 'https:') throw new Error('Agent 下载源必须是 https');
  if (!spec.resolved) throw new Error(`Agent 运行时 ${spec.package} 缺少下载地址`);
  return new URL(new URL(spec.resolved).pathname, base).href;
}
/** Resolve a moving channel to one verified artifact before downloading it. */
export async function latestAgentSpec(spec: AgentSpec, registry: string, fetcher: typeof fetch = fetch): Promise<AgentSpec> {
  if (spec.version !== 'latest') return spec;
  const base = new URL(registry);
  if (base.protocol !== 'https:') throw new Error('Agent 下载源必须是 https');
  async function metadata(name: string, version: string) {
    const url = new URL(`${encodeURIComponent(name)}/${encodeURIComponent(version)}`, base.href.replace(/\/?$/, '/'));
    const response = await fetcher(url, { signal: AbortSignal.timeout(15_000) });
    if (!response.ok) throw new Error(`Agent 最新版本检查失败 (${response.status})`);
    return response.json();
  }
  const name = spec.releasePackage ?? spec.package;
  let release = await metadata(name, 'latest');
  if (spec.releasePackage) {
    // Codex publishes native packages as npm aliases of its main package.
    const alias = release.optionalDependencies?.[spec.package];
    const prefix = `npm:${name}@`;
    if (typeof alias !== 'string' || !alias.startsWith(prefix)) throw new Error(`Agent 最新版本缺少平台包：${spec.package}`);
    release = await metadata(name, alias.slice(prefix.length));
  }
  if (release.name !== name || typeof release.version !== 'string'
    || !/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(release.version) || release.version.includes('..')
    || typeof release.dist?.tarball !== 'string' || !/^sha(?:256|512)-[A-Za-z0-9+/]+=*$/.test(release.dist?.integrity ?? '')) {
    throw new Error('Agent 最新版本缺少有效的版本、下载地址或完整性信息');
  }
  return { ...spec, version: release.version, resolved: release.dist.tarball, integrity: release.dist.integrity };
}
function tar(args: string[]): Promise<void> {
  return new Promise((done, reject) => {
    const child = spawn('tar', args, { stdio: 'ignore' });
    child.once('error', reject);
    child.once('exit', code => code === 0 ? done() : reject(new Error('Agent 运行时解压失败')));
  });
}
export class AgentRuntimes {
  private latest = new Map<string, AgentSpec>();
  private installs = new Map<string, Promise<AgentStatus>>();
  private mutationTail: Promise<unknown> = Promise.resolve();
  constructor(readonly root: string, readonly runtime: string, readonly options: { registry?: string; fetch?: typeof fetch; specs?: AgentSpec[]; environment?: () => NodeJS.ProcessEnv; log?: (message: string) => void } = {}) {}
  get directory() { return resolve(this.root, 'agents'); }
  get statePath() { return resolve(this.directory, 'agents-state.json'); }
  get profileManifest() { return resolve(this.root, 'dsh/profiles/web/package.json'); }
  private registry() { return this.options.registry ?? process.env.WORKA_AGENT_REGISTRY ?? 'https://registry.npmjs.org'; }
  async specs(): Promise<AgentSpec[]> {
    if (this.options.specs) return this.options.specs;
    return (await readJson(resolve(this.runtime, 'agents.json'), { agents: [] })).agents;
  }
  async spec(provider: string): Promise<AgentSpec> {
    const spec = (await this.specs()).find(item => item.provider === provider);
    if (!spec) throw new Error(`未知的 Agent 运行时：${provider}`);
    return spec;
  }
  binaryPath(spec: AgentSpec, version = spec.version) { return resolve(this.directory, spec.provider, version, spec.binary!); }
  private configPath(spec: AgentSpec) { return resolve(this.options.environment?.().HOME ?? homedir(), spec.configProbe!); }
  async configured(spec: AgentSpec): Promise<boolean> {
    if (!spec.configProbe) return true;
    return existsSync(this.configPath(spec)) || !!spec.configDefaults && existsSync(resolve(this.runtime, spec.configDefaults));
  }
  /** Prepare a plugin before stopping the host; existing user configuration wins. */
  async prepareInstall(provider: string, onProgress?: Progress): Promise<AgentSpec> {
    const spec = await this.spec(provider);
    if (spec.kind !== 'plugin') return spec;
    if (spec.archive !== undefined) {
      if (spec.integrity) verifyIntegrity(await readFile(resolve(this.runtime, spec.archive)), spec.integrity);
    } else {
      if (!spec.resolved || !spec.integrity) throw new Error(`Agent 插件 ${spec.package} 缺少固定下载地址或完整性校验`);
      const staging = resolve(this.directory, 'plugin-archives');
      const staged = resolve(staging, stagedPluginFilename(spec));
      await mkdir(staging, { recursive: true });
      let ready = false;
      try {
        verifyIntegrity(await readFile(staged), spec.integrity);
        ready = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') await rm(staged, { force: true });
      }
      if (ready) {
        onProgress?.(99);
      } else {
        const partial = `${staged}.${randomUUID()}.partial`;
        try {
          await this.download(tarballUrl(spec, this.registry()), partial, spec.integrity, onProgress);
          await rename(partial, staged);
        } finally {
          await rm(partial, { force: true });
        }
      }
    }
    if (spec.configProbe && !existsSync(this.configPath(spec))) {
      if (!spec.configDefaults) throw new Error(`请先创建配置文件 ~/${spec.configProbe}，再安装接入`);
      const bytes = await readFile(resolve(this.runtime, spec.configDefaults));
      if (spec.configDefaultsIntegrity) verifyIntegrity(bytes, spec.configDefaultsIntegrity);
      const path = this.configPath(spec);
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      try { await writeFile(path, bytes, { flag: 'wx', mode: 0o600 }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    }
    return spec;
  }
  private async pluginInstallation(spec: AgentSpec): Promise<{ installed: boolean; version?: string }> {
    const manifest = await readJson(this.profileManifest, {});
    const installed = typeof manifest.dependencies?.[spec.package] === 'string';
    if (!installed) return { installed: false };
    const entry = await readJson(resolve(dirname(this.profileManifest), 'node_modules', spec.package, 'package.json'), {});
    return { installed, version: entry.version };
  }
  async list(): Promise<AgentStatus[]> {
    const states = await readJson(this.statePath, {});
    const result: AgentStatus[] = [];
    for (const spec of await this.specs()) {
      const kind = spec.kind ?? 'binary';
      if (kind === 'plugin') {
        const { installed, version } = await this.pluginInstallation(spec);
        result.push({
          provider: spec.provider, name: spec.name, kind, sizeMB: spec.sizeMB, installed,
          outdated: installed && version !== spec.version,
          configured: await this.configured(spec), configProbe: spec.configProbe,
          bundledConfig: !!spec.configDefaults,
          ...(spec.settingsSection ? { settingsSection: spec.settingsSection } : {}),
          version,
        });
        continue;
      }
      const saved = states[spec.provider];
      const path = saved?.version ? this.binaryPath(spec, saved.version) : undefined;
      const valid = !!path && await executable(path);
      const targetVersion = spec.version === 'latest' ? this.latest.get(spec.provider)?.version : spec.version;
      result.push({ provider: spec.provider, name: spec.name, kind, sizeMB: spec.sizeMB, installed: valid, outdated: valid && targetVersion !== undefined && saved.version !== targetVersion, version: valid ? saved.version : undefined, path: valid ? path : undefined });
    }
    return result;
  }
  // Binary agents: any installed version stays usable; the patch points at it until an update lands.
  async resolve(provider: string): Promise<string | undefined> {
    return (await this.list()).find(item => item.provider === provider)?.path;
  }
  /** Pinned plugins mutate the profile and must finish before the host starts. */
  async updateInstalledPlugins() {
    for (const spec of await this.specs()) {
      if (spec.kind !== 'plugin') continue;
      const current = await this.pluginInstallation(spec);
      if (!current.installed || current.version === spec.version) continue;
      await this.install(spec.provider);
      if ((await this.pluginInstallation(spec)).version !== spec.version) {
        throw new Error(`${spec.name} 插件版本与应用要求不一致`);
      }
    }
  }
  /**
   * Called before starting the host. Moving channels (such as Codex `latest`) check
   * upstream and switch on the next launch; fixed runtimes only move when an App
   * pins a different version. An offline update keeps the installed binary.
   */
  async updateInstalled() {
    const receipts = await readJson(this.statePath, {});
    for (const spec of await this.specs()) {
      const version = receipts[spec.provider]?.version;
      if ((spec.kind ?? 'binary') !== 'binary' || !version) continue;
      if (version === spec.version && await executable(this.binaryPath(spec, version))) continue;
      try { await this.install(spec.provider); }
      catch (error) { this.options.log?.(`${spec.name} 运行时未能更新或恢复：${error}\n`); }
    }
  }
  private mutate<T>(operation: () => Promise<T>): Promise<T> {
    const pending = this.mutationTail.then(operation);
    this.mutationTail = pending.catch(() => {});
    return pending;
  }
  install(provider: string, onProgress?: Progress): Promise<AgentStatus> {
    const existing = this.installs.get(provider);
    if (existing) return existing;
    const pending = this.mutate(() => this.installRuntime(provider, onProgress));
    this.installs.set(provider, pending);
    const clear = () => { this.installs.delete(provider); };
    void pending.then(clear, clear);
    return pending;
  }
  private async installRuntime(provider: string, onProgress?: Progress): Promise<AgentStatus> {
    let spec = await this.prepareInstall(provider, onProgress);
    if ((spec.kind ?? 'binary') === 'plugin') {
      const staging = resolve(this.directory, 'plugin-archives');
      const stagedName = stagedPluginFilename(spec);
      const staged = resolve(staging, stagedName);
      if (spec.archive !== undefined) {
        const archive = resolve(this.runtime, spec.archive);
        // pnpm encodes the tarball path into its store index filename, so a deeply
        // nested .app path can exceed NAME_MAX — stage the archive under the data
        // directory and keep it there, because the profile manifest references it.
        await mkdir(staging, { recursive: true });
        await copyFile(archive, staged);
      }
      await this.dshPlugin(['add', `${spec.package}@file:${staged}`, '--save-exact', '--config.auto-install-peers=false']);
      const prefix = `${spec.package.replace(/^@/, '').replace('/', '-')}-`;
      for (const entry of await readdir(staging)) if (entry.startsWith(prefix) && entry !== stagedName) await rm(resolve(staging, entry), { force: true });
      onProgress?.(100);
      return (await this.list()).find(item => item.provider === provider)!;
    }
    spec = await latestAgentSpec(spec, this.registry(), this.options.fetch);
    this.latest.set(provider, spec);
    const current = (await this.list()).find(item => item.provider === provider)!;
    if (current.installed && current.version === spec.version) { onProgress?.(100); return current; }
    const target = resolve(this.directory, spec.provider, spec.version);
    const archive = resolve(this.directory, `.${spec.provider}-${spec.version}.tgz`);
    await rm(target, { recursive: true, force: true });
    await mkdir(target, { recursive: true });
    try {
      await this.download(tarballUrl(spec, this.registry()), archive + '.partial', spec.integrity!, onProgress);
      await rename(archive + '.partial', archive);
      // npm tarballs wrap content in a top-level package/ directory.
      await tar(['-xzf', archive, '-C', target, '--strip-components=1']);
      const binary = this.binaryPath(spec);
      await chmod(binary, 0o755);
      if (!await executable(binary)) throw new Error('Agent 运行时不完整，请重新下载');
      const states = await readJson(this.statePath, {});
      states[spec.provider] = { version: spec.version };
      await atomic(this.statePath, states);
      onProgress?.(100);
      return (await this.list()).find(item => item.provider === provider)!;
    } catch (error) {
      await rm(target, { recursive: true, force: true });
      this.options.log?.(`Agent 运行时安装失败：${error}`);
      throw error;
    } finally { await rm(archive, { force: true }); await rm(archive + '.partial', { force: true }); }
  }
  // The running host may still reference the previous version. Prune only after it stops.
  prune(provider: string) { return this.mutate(() => this.pruneRuntime(provider)); }
  private async pruneRuntime(provider: string) {
    const spec = await this.spec(provider);
    if ((spec.kind ?? 'binary') !== 'binary') return;
    const current = (await this.list()).find(item => item.provider === provider)!;
    if (!current.installed) return;
    for (const entry of await readdir(resolve(this.directory, provider))) {
      if (entry !== current.version) await rm(resolve(this.directory, provider, entry), { recursive: true, force: true });
    }
  }
  remove(provider: string) { return this.mutate(() => this.removeRuntime(provider)); }
  private async removeRuntime(provider: string) {
    const spec = await this.spec(provider);
    if ((spec.kind ?? 'binary') === 'plugin') {
      await this.dshPlugin(['remove', spec.package]);
      const staging = resolve(this.directory, 'plugin-archives');
      const prefix = `${spec.package.replace(/^@/, '').replace('/', '-')}-`;
      for (const entry of await readdir(staging).catch(() => [] as string[])) if (entry.startsWith(prefix)) await rm(resolve(staging, entry), { force: true });
      return;
    }
    await rm(resolve(this.directory, spec.provider), { recursive: true, force: true });
    const states = await readJson(this.statePath, {});
    delete states[spec.provider];
    await atomic(this.statePath, states);
  }
  // Plugin installs mutate the profile through the DSH package manager, like a Worka update.
  private dshPlugin(args: string[]): Promise<void> {
    const environment = { ...(this.options.environment?.() ?? { ...runtimeEnvironment(this.runtime), DSH_HOME: resolve(this.root, 'dsh') }), ELECTRON_RUN_AS_NODE: '1' };
    return withDetachedRuntimeLinks(resolve(this.root, 'dsh/profiles/web'), this.runtime, () => new Promise<void>((done, reject) => {
      const child = spawn(runtimeNodeExecutable(this.runtime), [resolve(this.runtime, 'node_modules/@deepseek-ai/dsh/lib/bin.js'), 'plugin', '--profile', 'web', ...args], { env: environment, cwd: resolve(this.root, 'dsh/profiles/web'), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      let output = '';
      child.stdout!.on('data', data => { output = (output + String(data)).slice(-8192); });
      child.stderr!.on('data', data => { output = (output + String(data)).slice(-8192); });
      child.once('error', reject);
      child.once('exit', code => code === 0 ? done() : reject(new Error(`Agent 插件安装失败：${output.trim().split('\n').pop() ?? `退出码 ${code}`}`)));
    }));
  }
  private async download(url: string, path: string, integrity: string, onProgress?: Progress) {
    const fetcher = this.options.fetch ?? fetch;
    const response = await fetcher(url, { signal: AbortSignal.timeout(15 * 60_000), redirect: 'follow' });
    if (!response.ok || !response.body) throw new Error(`Agent 运行时下载失败 (${response.status})`);
    const total = Number(response.headers.get('content-length')) || 0;
    const dash = integrity.indexOf('-');
    const hash = createHash(integrity.slice(0, dash));
    let received = 0;
    await pipeline(Readable.fromWeb(response.body as unknown as import('node:stream/web').ReadableStream<Uint8Array>), async function* (source) {
      for await (const chunk of source) {
        hash.update(chunk);
        received += chunk.length;
        if (total) onProgress?.(Math.min(99, Math.round(received / total * 100)));
        yield chunk;
      }
    }, createWriteStream(path));
    if (hash.digest('base64') !== integrity.slice(dash + 1)) throw new Error('Agent 运行时完整性校验失败，请重新下载');
  }
}

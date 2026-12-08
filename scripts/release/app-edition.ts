import { execFile } from 'node:child_process';
import { isDeepStrictEqual, promisify } from 'node:util';
import { assertContentSafe } from './git';
import { cp, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import semver from 'semver';
import { auditReleasePayload } from '../release-audit.mjs';
import { resolve, dirname, relative, isAbsolute } from 'node:path';
import { parseMarketSettings } from '../../src/market/settings';
import { parseGitHubHosts, publicGitHubHost } from '../../src/github-repository';
import { parseAgentManifestSource, type AgentManifestSource } from './agent-manifest-source';
import { readAgentPluginConfig } from './agent-plugin-config';
import { createHash } from 'node:crypto';

export type AppEdition = 'internal' | 'external';
export interface AppInputs {
  internalTrustedHosts?: string[];
  internalRegistry?: string;
  runtimePackages?: Record<string, string>;
  /** Reviewed local backend archives included only in the internal distribution. */
  runtimeExtensions?: Record<string, string>;
  publicRuntimePackages?: Record<string, string>;
  connectionClientBundle?: string;
  agentManifest?: string;
  /** Self-contained model plugin release, resolved once from its upstream. */
  agentManifestSource?: AgentManifestSource;
  /** Reviewed, self-contained templates directory for the internal developer desktop. */
  officialTemplates?: string;
  githubAuth?: string;
  market?: string;
}

/** Public builds never inherit private inputs from local configuration or the shell. */
export function editionInputs(edition: AppEdition, config: AppInputs): AppInputs {
  if (edition === 'external') return { connectionClientBundle: config.connectionClientBundle, runtimePackages: config.publicRuntimePackages };
  if (config.agentManifestSource) parseAgentManifestSource(config.agentManifestSource);
  else if (!config.agentManifest || !isAbsolute(config.agentManifest)) throw new Error('公司内版需要 agentManifestSource 或绝对路径 agentManifest');
  for (const key of ['market', 'githubAuth'] as const) {
    if (!config[key] || !isAbsolute(config[key])) throw new Error(`公司内版需要在本机配置中设置绝对路径 ${key}`);
  }
  return config;
}

/** Validate the internal store and its matching browser authorization before building. */
export async function readInternalMarketConfig(config: Pick<AppInputs, 'market' | 'githubAuth'>) {
  for (const key of ['market', 'githubAuth'] as const) {
    if (!config[key] || !isAbsolute(config[key])) throw new Error(`公司内版需要在本机配置中设置绝对路径 ${key}`);
  }
  const market = parseMarketSettings(JSON.parse(await readFile(config.market!, 'utf8')));
  const hosts = parseGitHubHosts(JSON.parse(await readFile(config.githubAuth!, 'utf8')));
  if (!hosts.some(host => host.origin === new URL(market.catalogUrl).origin)) throw new Error('内部市场的站点必须同时配置在 githubAuth 中');
  return { market, hosts };
}

/** Compare the actual staged/packaged files with this build's validated local inputs. */
export async function verifyMarketPayload(packageRoot: string, expected?: Awaited<ReturnType<typeof readInternalMarketConfig>>, runtimeRoot?: string, publicClientId?: string) {
  const files: [string, unknown][] = [
    [resolve(packageRoot, 'dist/market.json'), expected?.market],
    [resolve(packageRoot, 'dist/github-auth.json'), expected && { hosts: expected.hosts }],
    [resolve(packageRoot, 'dist/internal-release.json'), expected && { edition: 'internal' }],
    [resolve(packageRoot, 'dist/public-github-client-id.json'), !expected && publicClientId ? publicGitHubHost(publicClientId).clientId : undefined],
  ];
  if (runtimeRoot) files.push([resolve(runtimeRoot, 'github-auth.json'), expected && { hosts: expected.hosts }]);
  for (const [path, value] of files) {
    let actual: unknown;
    try { actual = JSON.parse(await readFile(path, 'utf8')); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    if (!isDeepStrictEqual(actual, value)) throw new Error(`发行制品的市场配置与本轮输入不一致（缺失、变更或外版残留）：${path}`);
  }
}

/** Read install defaults from the selected provider archive. */
export async function agentConfigDefaults(path: string, agent: { archive: string; package?: string; version?: string; configProbe?: string; configDefaults?: string }) {
  if (agent.configProbe !== undefined && (typeof agent.configProbe !== 'string' || !agent.configProbe || isAbsolute(agent.configProbe)
    || agent.configProbe.split(/[\\/]/).includes('..'))) throw new Error('插件默认配置需要相对于用户目录的 configProbe');
  if (agent.configDefaults !== undefined) throw new Error('接入清单不能指定 configDefaults；默认配置必须包含在插件归档中');
  if (!agent.configProbe) return;
  const defaults = await readAgentPluginConfig(resolve(dirname(path), agent.archive), {
    package: agent.package, version: agent.version, configProbe: agent.configProbe, required: true,
  });
  if (!defaults) throw new Error('接入插件必须携带 configDefaults，不能依赖用户本机预置配置');
  return { path: `agent-configs/${createHash('sha256').update(agent.archive).digest('hex')}.json`, bytes: defaults.bytes };
}

export async function validateAgentManifest(path: string) {
  const { agents } = JSON.parse(await readFile(path, 'utf8'));
  const bundledPlugins = Array.isArray(agents) ? agents.filter(agent => agent.kind === 'plugin' && agent.archive !== undefined) : [];
  if (!bundledPlugins.length) throw new Error('公司内版 agentManifest 必须包含接入插件');
  for (const agent of bundledPlugins) {
    const archive = agent.archive;
    if (typeof archive !== 'string' || !archive.startsWith('agent-plugins/') || isAbsolute(archive)
      || relative('agent-plugins', archive).startsWith('..')) throw new Error('插件归档必须位于 agent-plugins/ 内');
    if (!(await stat(resolve(dirname(path), archive))).isFile()) throw new Error('接入插件归档不存在');
    await agentConfigDefaults(path, agent);
  }
}

/** Audit explicit public compatibility archives, including their local archive dependencies. */
export async function validatePublicRuntimePackages(packages: Record<string, string> = {}, forbidden: string[] = []) {
  const tar = promisify(execFile), checked = new Set<string>();
  const host = JSON.parse(await readFile(resolve(import.meta.dir, '../../package.json'), 'utf8'));
  async function check(source: string) {
    if (!source.startsWith('file:') || !source.endsWith('.tgz')) throw new Error('publicRuntimePackages 必须使用已审阅的本地 tgz');
    const path = resolve(source.slice(5));
    if (checked.has(path)) return;
    checked.add(path);
    const { stdout } = await tar('tar', ['-xOzf', path], { maxBuffer: 64 * 1024 * 1024 });
    assertContentSafe(stdout, '外版兼容插件归档', forbidden);
    if (/\/Users\//.test(stdout)) throw new Error('外版兼容插件归档包含内部或个人路径');
    const manifest = JSON.parse((await tar('tar', ['-xOf', path, 'package/package.json'])).stdout);
    for (const [name, range] of Object.entries(manifest.peerDependencies ?? {})) {
      const expected = (name === '@deepseek-ai/dsh' || name.startsWith('@deepseek-ai/dsh-')) ? host.peerDependencies['@deepseek-ai/dsh']
        : name === 'react' ? host.dependencies.react : undefined;
      if (expected && (typeof range !== 'string' || !semver.satisfies(expected, range)))
        throw new Error(`兼容归档 peer 与目标宿主不匹配：${manifest.name} ${name} ${String(range)}，目标 ${expected}`);
    }
    // A directory audit supplies the real dependency namespace rather than
    // mistaking an input path containing /worka/ for the Worka package itself.
    const audit = await mkdtemp(resolve(tmpdir(), 'compatibility-archive-'));
    try {
      await cp(path, resolve(audit, 'provider.tgz'));
      await auditReleasePayload(audit, { allowDependencies: true });
    } finally { await rm(audit, { recursive: true, force: true }); }
    for (const field of ['dependencies', 'optionalDependencies']) {
      for (const spec of Object.values(manifest[field] ?? {})) {
        if (typeof spec === 'string' && spec.startsWith('file:')) await check(`file:${resolve(dirname(path), spec.slice(5))}`);
      }
    }
  }
  for (const source of Object.values(packages)) await check(source);
}

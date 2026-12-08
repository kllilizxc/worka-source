import { formatRepositorySource, parseRepositorySource } from './repository-source';
import { highestReleaseTag } from '../git-source';
import { execFile } from 'node:child_process';
import type { RepositorySource, UpdateConfig } from './types';
export function command(file: string, args: string[], cwd?: string, signal?: AbortSignal, environment?: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolve, reject) => execFile(file, args, { cwd, signal, timeout: 60_000, maxBuffer: 4 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...environment } }, (error, stdout, stderr) => error ? reject(new Error(stderr.trim() || error.message)) : resolve(stdout.trim())));
}
export function webAddress(value: string): string {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error('地址必须为不含凭据的 HTTP(S) URL');
  return url.href.replace(/\/$/, '');
}
export function repositoryHost(repository: string): string {
  if (/^[\w.-]+@[\w.-]+:[\w./-]+$/.test(repository)) return repository.slice(repository.indexOf('@') + 1, repository.indexOf(':'));
  const url = new URL(repository);
  if (!['https:', 'ssh:'].includes(url.protocol) || url.password || url.search || url.hash || (url.protocol === 'https:' && url.username)) throw new Error('仓库必须使用无凭据的 HTTPS 或 SSH 地址');
  return url.hostname;
}
export function allowedRepository(repository: string, config: UpdateConfig) {
  if (!config.github || repositoryHost(repository) !== new URL(config.github).hostname) throw new Error('仓库不属于当前 GitHub 源；请配置该便笺的真实仓库地址');
  return repository;
}
export function validateConfig(input: UpdateConfig): UpdateConfig {
  if (!input || typeof input !== 'object') throw new Error('无效更新配置');
  if (input.autoUpdate !== undefined && typeof input.autoUpdate !== 'boolean') throw new Error('无效自动更新设置');
  const config: UpdateConfig = {
    registry: input.registry ? webAddress(input.registry) : '',
    github: input.github ? webAddress(input.github) : '',
    packageName: input.packageName ?? '',
    workaRepository: input.workaRepository ?? '',
    repositories: {},
    ...(input.autoUpdate !== undefined ? { autoUpdate: input.autoUpdate } : {}),
  };
  if (config.packageName && !/^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/.test(config.packageName)) throw new Error('无效包名');
  if (config.workaRepository) {
    const source = parseRepositorySource({ repository: config.workaRepository });
    allowedRepository(source.repository, config);
    config.workaRepository = formatRepositorySource(source);
  }
  for (const [id, source] of Object.entries(input.repositories ?? {})) {
    if (!source || typeof source.repository !== 'string') throw new Error('无效仓库来源');
    if (!source.repository.trim()) continue;
    const parsed = parseRepositorySource(source);
    repositoryHost(parsed.repository);
    config.repositories[id] = parsed;
  }
  return config;
}
export function registryArgs(config: UpdateConfig) {
  if (!config.registry || !config.packageName) throw new Error('请先配置 npm registry 和包名');
  return ['--fetch-retries=0', `--registry=${config.registry}`, ...(config.packageName.startsWith('@') ? [`--${config.packageName.split('/')[0]}:registry=${config.registry}`] : [])];
}
export async function packageMetadata(config: UpdateConfig, version = 'latest', signal?: AbortSignal, execute = command) {
  if (!/^[\w.+-]+$/.test(version)) throw new Error('无效版本');
  const value = JSON.parse(await execute('npm', ['view', `${config.packageName}@${version}`, '--json', ...registryArgs(config)], undefined, signal));
  if (typeof value.version !== 'string' || !value.dist?.tarball || !value.dist?.integrity) throw new Error('registry 缺少版本或完整性信息');
  if (version !== 'latest' && value.version !== version) throw new Error('registry 返回的版本与固定目标不一致');
  const archive = new URL(value.dist.tarball);
  if (archive.origin !== new URL(config.registry).origin) throw new Error('制品地址超出配置的 registry，停止下载');
  return value as { version: string; dist: { tarball: string; integrity: string }; engines?: Record<string,string>; peerDependencies?: Record<string,string> };
}
/** Use the verified tarball, avoiding a second resolution through npm's differently cached install metadata. */
export async function packPackage(config: UpdateConfig, version: string, cwd: string, signal?: AbortSignal, execute = command) {
  const metadata = await packageMetadata(config, version, signal, execute);
  const [packed] = JSON.parse(await execute('npm', ['pack', metadata.dist.tarball, '--ignore-scripts', '--json', ...registryArgs(config)], cwd, signal));
  if (packed?.integrity !== metadata.dist.integrity) throw new Error('下载制品完整性校验失败');
  return { filename: packed.filename as string, integrity: packed.integrity as string };
}
export async function gitHead(repository: string, ref: string | undefined, config: UpdateConfig, signal?: AbortSignal, environment?: NodeJS.ProcessEnv) {
  const parsed = parseRepositorySource({ repository, ref });
  allowedRepository(parsed.repository, config);
  const output = await command('git', ['-c', 'http.followRedirects=false', 'ls-remote', '--symref', parsed.repository, `refs/heads/${parsed.ref}`], undefined, signal, environment);
  const line = output.split('\n').find(line => /^[a-f0-9]{40,64}\s/.test(line));
  if (!line) throw new Error('无法找到仓库跟踪分支');
  return line.split(/\s/)[0]!;
}
/** An annotated tag has a separate peeled commit row; use it in preference to its tag object. */
export async function gitReleaseHead(source: RepositorySource, config: UpdateConfig, signal?: AbortSignal, environment?: NodeJS.ProcessEnv) {
  const repository = allowedRepository(source.repository, config);
  const output = await command('git', ['-c', 'http.followRedirects=false', 'ls-remote', '--tags', repository, 'refs/tags/v*'], undefined, signal, environment);
  const tags = new Map<string, string>();
  for (const line of output.split('\n')) {
    const match = /^([a-f0-9]{40,64})\s+refs\/tags\/(.*?)(\^\{\})?$/.exec(line);
    if (match && (match[3] || !tags.has(match[2]!))) tags.set(match[2]!, match[1]!);
  }
  let ref = highestReleaseTag(tags.keys());
  const installedCommit = tags.get(source.ref ?? '');
  // Older imports may already track a prerelease. Keep those bytes until a
  // newer stable tag exists, while still verifying the installed tag.
  if (source.ref && installedCommit && (!ref || newerVersion(source.ref.slice(1), ref.slice(1)))) ref = source.ref;
  if (!highestReleaseTag([source.ref ?? ''], true)) {
    if (ref) return {ref,commit:tags.get(ref)!,installedCommit:undefined};
    return {ref:source.ref,commit:await gitHead(repository,source.ref,config,signal,environment),installedCommit:undefined};
  }
  if (!ref) throw new Error('上游已没有可跟踪的版本标签');
  if (!installedCommit && (!source.ref || !newerVersion(ref.slice(1), source.ref.slice(1)))) throw new Error('上游已移除已安装的发行版本');
  return {ref, commit: tags.get(ref)!, installedCommit};
}
/** Compare release versions, including numeric prerelease identifiers. */
export function newerVersion(target: string, current: string): boolean {
  const parse = (version: string) => {
    const match = /^(\d+)\.(\d+)\.(\d+)(?:-([\w.-]+))?(?:\+[\w.-]+)?$/.exec(version);
    if (!match) throw new Error('无法比较版本，请核对已安装包版本');
    return { numbers: match.slice(1, 4).map(Number), prerelease: match[4]?.split('.') };
  };
  const a = parse(target), b = parse(current);
  for (let i = 0; i < 3; i++) if (a.numbers[i] !== b.numbers[i]) return a.numbers[i]! > b.numbers[i]!;
  if (!a.prerelease || !b.prerelease) return !a.prerelease && !!b.prerelease;
  for (let i = 0; i < Math.max(a.prerelease.length, b.prerelease.length); i++) {
    const x = a.prerelease[i], y = b.prerelease[i];
    if (x === y) continue;
    if (x === undefined || y === undefined) return y === undefined;
    const xn = /^\d+$/.test(x), yn = /^\d+$/.test(y);
    return xn && yn ? Number(x) > Number(y) : xn !== yn ? yn : x > y;
  }
  return false;
}

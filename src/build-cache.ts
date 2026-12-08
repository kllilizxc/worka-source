import { readdir, lstat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { satisfies, validRange } from 'semver';
import packageManifest from '../package.json';
import { authorOverrides } from './note-build-lock';
import type { RunRepairability } from '@dsh-workbench/runtime/internal';

/** The host release is the single source of framework/toolchain versions. */
export const BASE_DEPENDENCIES: Readonly<Record<string, string>> = Object.fromEntries(
  ['zod', 'react', 'react-dom', 'react-router', 'radix-ui', 'recharts', 'lucide-react', 'class-variance-authority', 'clsx', 'tailwind-merge', 'cmdk', 'vaul', 'react-day-picker', 'date-fns', '@adobe/react-spectrum', '@spectrum-icons/workflow', 'react-aria', 'react-aria-components', 'react-stately', 'mermaid'].map(name => [name, (packageManifest.dependencies as Record<string, string>)[name]!]),
);
// The public contract specifier resolves to the same managed, source-free SDK in
// notes through a subpath-only facade. Providers use the real Worka peer.
export const SDK_DEPENDENCIES: Readonly<Record<string, string>> = { '@dsh-workbench/react': 'file:./.sdk/react', '@dsh-workbench/runtime': 'file:./.sdk/runtime', '@realiz3r/worka-react': 'file:./.sdk/react', '@realiz3r/worka-ui': 'file:./.sdk/ui', '@realiz3r/worka-runtime': 'file:./.sdk/runtime', '@realiz3r/worka': 'file:./.sdk/runtime/contracts' };
export const MANAGED_DEPENDENCIES = { ...BASE_DEPENDENCIES, ...SDK_DEPENDENCIES };

/** Author ranges are compatibility requirements; the host chooses the shared copy. */
export function noteBuildManifest(manifest: Record<string, any>): Record<string, any> {
  const result: Record<string, any> = { ...manifest, overrides: authorOverrides(manifest) };
  delete result.resolutions;
  for (const field of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies', 'overrides']) {
    if (!result[field]) continue;
    const entries = { ...result[field] };
    const worka = entries['@realiz3r/worka'];
    if (worka !== undefined) {
      if (field === 'peerDependencies') {
        if (typeof worka !== 'string' || !validRange(worka) || !satisfies(packageManifest.version, worka))
          throw new Error(`便笺 peerDependencies.@realiz3r/worka 要求 ${String(worka)}，与宿主 ${packageManifest.version} 不兼容`);
      } else if (worka !== SDK_DEPENDENCIES['@realiz3r/worka']) {
        throw new Error('便笺的 @realiz3r/worka 业务依赖不能被纯契约 SDK 替代；仅 extension-contracts 子路径由宿主管理，请移除重复依赖');
      }
    }
    for (const [name, version] of Object.entries(BASE_DEPENDENCIES)) {
      const spec = entries[name];
      if (spec !== undefined && (typeof spec !== 'string' || !validRange(spec) || !satisfies(version, spec))) {
        const guidance = name === 'react' || name === 'react-dom'
          ? `便笺仅支持宿主提供的 React ${version.split('.')[0]}；请移除重复声明或使用兼容的版本范围`
          : '请移除重复声明或升级宿主';
        throw new Error(`便笺 ${field}.${name} 要求 ${String(spec)}，与宿主提供的 ${version} 不兼容；${guidance}`);
      }
      // Peer declarations remain compatibility documentation. Other sections
      // must not create another framework copy or override the host's pins.
      delete entries[name];
    }
    for (const [name, spec] of Object.entries(SDK_DEPENDENCIES)) {
      if ((field === 'overrides' || field === 'resolutions') && entries[name] !== undefined && entries[name] !== spec)
        throw new Error(`便笺不能覆盖宿主 SDK：${field}.${name}`);
      delete entries[name];
    }
    result[field] = entries;
  }
  return { ...result, dependencies: { ...result.dependencies }, overrides: { ...result.overrides } };
}

export function registryTag(registry?: string): string | undefined {
  if (!registry) return undefined;
  try { return new URL(registry).hostname || undefined; } catch { return undefined; }
}

export interface InstallProgress { packages: number; bytes: number }

/** Count package folders and bytes that appeared in the Bun cache/node_modules. */
export async function measureInstall(cache: string, nodeModules: string, sizes = new Map<string, number>()): Promise<InstallProgress> {
  let packages = 0, bytes = 0;
  for (const root of [cache, nodeModules]) {
    for (const entry of await readdir(root).catch(() => [] as string[])) {
      const children = entry.startsWith('@') ? (await readdir(resolve(root, entry)).catch(() => [] as string[])).map(child => `${entry}/${child}`) : [entry];
      for (const child of children) {
        const path = resolve(root, child);
        if (child.endsWith('.npm')) { bytes += await lstat(path).then(stat => stat.size, () => 0); continue; }
        if (child.startsWith('.')) continue;
        packages += 1;
        if (!sizes.has(path)) sizes.set(path, await treeSize(path));
        bytes += sizes.get(path)!;
      }
    }
  }
  return { packages, bytes };
}

async function treeSize(path: string): Promise<number> {
  const stat = await lstat(path).catch(() => undefined);
  if (!stat) return 0;
  if (!stat.isDirectory()) return stat.size;
  let total = 0;
  for (const entry of await readdir(path).catch(() => [] as string[])) total += await treeSize(resolve(path, entry));
  return total;
}

export interface InstallAttemptResult { exitCode: number; stdout: string; stderr: string }
export interface InstallWatchOptions {
  /** Run exactly one install using the configured registry and existing cache. */
  run(attempt: { signal: AbortSignal }): Promise<InstallAttemptResult>;
  /** Output length and on-disk progress; any change counts as activity. */
  activity(): Promise<{ output: number } & InstallProgress>;
  /** Latest output of the running attempt, for a failure that has no result. */
  log?(): string;
  registry?: string;
  env?: Record<string, string | undefined>;
  signal: AbortSignal;
  stallMs?: number;
  pollMs?: number;
  now?: () => number;
}

/** A classified install failure; its message is the complete diagnostic. */
export class InstallFailure extends Error {
  override name = 'InstallFailure';
  constructor(message: string, readonly repairable: RunRepairability) { super(message); }
}

const PROXY_VARS = ['HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY'];
const INVALID_LOCK = /InvalidPackageInfo|failed to parse lockfile|Failed to resolve peer dependency|Ignoring lockfile/i;
const MANUAL = /ConnectionRefused|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|getaddrinfo|UNABLE_TO_|certificate|self[- ]signed|\b40[1347]\b|Unauthorized|Forbidden/i;
const TRANSIENT = /ECONNRESET|ETIMEDOUT|socket hang up|timed? ?out|\b50[0234]\b|\b429\b/i;
interface Attempt { reason: string; log: string; stalled: boolean; deadline: boolean }

/**
 * `bun install` with stall detection: an attempt with no output and no cache
 * growth for `stallMs` is aborted. Failures are reported without automatic retries.
 */
export async function watchedInstall(options: InstallWatchOptions): Promise<InstallAttemptResult> {
  const now = options.now ?? Date.now, stallMs = options.stallMs ?? 45_000, pollMs = options.pollMs ?? Math.min(5_000, stallMs / 3);
  const started = now();
  // Only one filesystem scan may run at a time.
  let pending: ReturnType<InstallWatchOptions['activity']> | undefined;
  const activity = () => pending ??= options.activity().finally(() => { pending = undefined; });
  const initial = await activity().catch(() => ({ output: 0, packages: 0, bytes: 0 }));
  let progress = initial;
  const attempts: Attempt[] = [];
  {
    options.signal.throwIfAborted();
    const stall = new AbortController();
    let snapshot = progress;
    let quietSince = now(), active = true, lastLog = options.log?.() ?? '';
    const timer = setInterval(() => {
      if (!active || options.signal.aborted) return;
      const currentLog = options.log?.() ?? '';
      if (currentLog !== lastLog) { lastLog = currentLog; quietSince = now(); }
      if (INVALID_LOCK.test(currentLog)) { stall.abort(new Error('锁文件无效或依赖不完整，请重新构建发布包')); return; }
      if (pending) {
        if (now() - quietSince >= stallMs) stall.abort(new Error(`${Math.round(stallMs / 1000)} 秒没有任何可确认的下载或输出`));
        return;
      }
      void activity().then(current => {
        if (!active || options.signal.aborted) return;
        if (current.output !== snapshot.output || current.packages !== snapshot.packages || current.bytes !== snapshot.bytes) { snapshot = progress = current; quietSince = now(); }
        else if (now() - quietSince >= stallMs) stall.abort(new Error(`${Math.round(stallMs / 1000)} 秒没有任何下载或输出`));
      }, () => {});
    }, pollMs);
    let attempt: Attempt;
    try {
      options.signal.throwIfAborted();
      const result = await options.run({ signal: AbortSignal.any([options.signal, stall.signal]) });
      if (!stall.signal.aborted && !options.signal.aborted && result.exitCode === 0 && !INVALID_LOCK.test(`${result.stdout}\n${result.stderr}`)) return result;
      attempt = { reason: `退出码 ${result.exitCode}`, log: `${result.stderr}\n${result.stdout}`.trim(), stalled: false, deadline: false };
    } catch (error) {
      if (!stall.signal.aborted && !options.signal.aborted) throw error;
      attempt = { reason: '', log: '', stalled: false, deadline: false };
    } finally { active = false; clearInterval(timer); }
    if (options.signal.aborted) {
      const reason = options.signal.reason instanceof Error ? options.signal.reason.message : String(options.signal.reason);
      // Only the operation's deadline is an install failure; a cancellation stays a cancellation.
      if (!/超时/.test(reason)) throw options.signal.reason;
      attempts.push({ ...attempt, reason, deadline: true, log: attempt.log || options.log?.() || '' });
    } else if (stall.signal.aborted) attempt = { ...attempt, reason: (stall.signal.reason as Error).message, stalled: true, log: attempt.log || options.log?.() || '' };
    if (!options.signal.aborted) attempts.push(attempt);
  }
  // A completed attempt must not wait for a slow poll just to report its failure.
  // Use the last completed sample; diagnostics must not start a blocking filesystem scan.
  throw installFailure({ attempts, elapsedMs: now() - started, packages: Math.max(0, progress.packages - initial.packages), bytes: Math.max(0, progress.bytes - initial.bytes), registry: options.registry, env: options.env ?? {} });
}

export function installFailure(input: { attempts: Attempt[]; elapsedMs: number; packages: number; bytes: number; registry?: string; env: Record<string, string | undefined> }): InstallFailure {
  const last = input.attempts.at(-1)!;
  const log = input.attempts.map(attempt => attempt.log).filter(Boolean).join('\n');
  const proxies = PROXY_VARS.filter(name => input.env[name] || input.env[name.toLowerCase()]);
  const host = registryTag(input.registry) ?? 'registry.npmjs.org';
  // A registry that refuses or returns nothing needs configuration; slow progress is transient.
  const repairable: RunRepairability = INVALID_LOCK.test(log) ? 'diagnose' : MANUAL.test(log) ? 'manual'
    : TRANSIENT.test(log) ? 'retryable'
    : last.stalled || last.deadline ? 'retryable'
    : 'diagnose';
  const meaning = { retryable: '安装中断或无进展，请检查输出和网络后重试', manual: '包源不可达或需要配置，重试不会改变结果', diagnose: '依赖声明或安装脚本出错，需要查看输出' }[repairable];
  const tried = input.attempts.map((attempt, index) => `第 ${index + 1} 次：${attempt.reason}`).join('；');
  return new InstallFailure([
    `安装依赖失败：${last.reason}`,
    `阶段：安装依赖；${tried}`,
    `耗时：${Math.round(input.elapsedMs / 1000)} 秒`,
    `已获取：${input.packages} 个包，${(input.bytes / 1024 / 1024).toFixed(1)} MB`,
    `包源：${host}${input.registry ? '（工作台配置）' : '（默认）'}`,
    `代理：${proxies.length ? `已设置 ${proxies.join('、')}` : '未设置'}`,
    `分类：${repairable}（${meaning}）`,
    ...(log ? [`最后输出：\n${log.slice(-2000)}`] : []),
  ].join('\n'), repairable);
}


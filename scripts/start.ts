/**
 * Dev launcher for this repository's workbench plugin.
 *
 * Boots the plugin with the DSH installation selected by this checkout.
 * The native loop and its services must share module identities, including
 * when a Web profile overrides packages from that installation.
 *
 * Usage: bun scripts/start.ts [options]
 *   --port <n>       listen port (default 4280)
 *   --patch <file>   patch overlay (default .workbench/development.patch.yml)
 *   --dsh <path>     dsh entry (a .js entry or an executable); otherwise
 *                    $WORKBENCH_DSH, then the checkout's selected installation
 *   --build          run `bun run build` first
 *   --market-config <dir> use an explicitly configured market in development
 *   --replace        stop whatever already listens on the port, then boot
 *   --trusted-host <host[:port]>   external Host accepted by DSH /api and Workbench
 *   --no-open        do not open the default browser
 *   --cwd <dir>      working directory of the host (DSH's fallback workspace root)
 *   --dump           print the composed profile tree and exit
 *   --help           this text
 *
 * Before booting, the checkout's `@deepseek-ai/*` links are re-aligned with the
 * selected Web profile (see scripts/link-dsh-deps.ts), so a `bun install` never
 * needs a manual repair step.
 */
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { assertInternalMarketHosts } from './internal-host-policy';
import { dirname, resolve } from 'node:path';
import { alignDshDeps, webDshEntry } from './link-dsh-deps';
import { ensureDevelopmentPatch } from './development-patch';
import { ensureDevelopmentRuntimePatch, resolveDevelopmentNode } from './development-runtime';
import { assertNativeToolIdentity } from './native-runtime-identity';
import { readInternalMarketConfig } from './release/app-edition';

// Persona tooling can mount another explicitly selected checkout without
// copying its implementation or executing that checkout's launcher scripts.
const root = process.env.WORKA_DEVELOPMENT_CHECKOUT ? resolve(process.env.WORKA_DEVELOPMENT_CHECKOUT) : resolve(import.meta.dir, '..');

interface Options {
  port: number;
  patch?: string;
  dsh?: string;
  marketConfig?: string;
  build: boolean;
  replace: boolean;
  dump: boolean;
  open: boolean;
  prepareTunnel: boolean;
  cwd?: string;
  trustedHosts: string[];
}

function parseArgs(argv: string[]): Options {
  const options: Options = { port: 4280, build: false, replace: false, dump: false, open: true, prepareTunnel: true, trustedHosts: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === '--help' || arg === '-h') { console.log(help()); process.exit(0); }
    else if (arg === '--build') options.build = true;
    else if (arg === '--replace') options.replace = true;
    else if (arg === '--trusted-host') { const value = argv[++index]; if (value === undefined || value === '') fail('--trusted-host needs host[:port]'); options.trustedHosts.push(value); }
    else if (arg === '--dump') options.dump = true;
    else if (arg === '--no-open') options.open = false;
    else if (arg === '--no-tunnel-setup') options.prepareTunnel = false;
    else if (arg === '--cwd') { const value = argv[++index]; if (!value) fail('--cwd 需要目录'); options.cwd = resolve(process.cwd(), value); }
    else if (arg === '--port') { const value = Number(argv[++index]); if (!Number.isInteger(value) || value <= 0) fail(`--port 需要端口号，收到 ${argv[index]}`); options.port = value; }
    else if (arg === '--patch') { const value = argv[++index]; if (!value) fail('--patch 需要文件路径'); options.patch = resolve(process.cwd(), value); }
    else if (arg === '--dsh') { const value = argv[++index]; if (!value) fail('--dsh 需要可执行或入口路径'); options.dsh = resolve(process.cwd(), value); }
    else if (arg === '--market-config') { const value = argv[++index]; if (!value || value.startsWith('--')) fail('--market-config 需要配置目录或文件路径'); options.marketConfig = resolve(process.cwd(), value); }
    else fail(`未知参数 ${arg}（--help 查看用法）`);
  }
  return options;
}

function help(): string {
  return [
    '用法: bun scripts/start.ts [选项]',
    '',
    '  --port <n>      监听端口（默认 4280）',
    '  --patch <file>  patch 覆盖层（默认 .workbench/development.patch.yml，缺失时自动生成）',
    '  --dsh <path>    dsh 入口（.js 入口或可执行文件）；否则依次尝试 $WORKBENCH_DSH、',
    '                  当前 checkout 选中的 DSH 安装',
    '  --build         启动前先跑 bun run build',
    '  --market-config <path>  显式使用目录或 release.json 中的市场与授权配置',
    '  --replace       先停掉占用该端口的进程再启动',
    '  --trusted-host <host[:port]>  external Host accepted by DSH /api and Workbench (repeatable)',
    '  --no-open       不打开默认浏览器',
    '  --no-tunnel-setup  跳过可选远程连接客户端的准备',
    '  --cwd <dir>     宿主的工作目录（DSH 默认工作区根）',
    '  --dump          只打印合成后的 profile 配置',
    '  --help          显示本说明',
  ].join('\n');
}

function fail(message: string): never {
  console.error(`start: ${message}`);
  process.exit(1);
}

/** Explicit overrides remain available; the default shares the checkout's installation. */
function resolveDsh(options: Options): string {
  const candidates = [
    options.dsh,
    process.env.WORKBENCH_DSH,
  ].filter((value): value is string => Boolean(value));
  for (const candidate of candidates) {
    const target = resolveCandidate(candidate);
    if (target) return target;
  }
  return webDshEntry(root);
}

/** Accepts a JS entry, or a `.bin/dsh` shim whose link target is the entry. */
function resolveCandidate(candidate: string): string | undefined {
  if (!existsSync(candidate)) return undefined;
  return realpathSync(candidate);
}

function runShell(argv: string[]): number {
  const result = Bun.spawnSync(argv, { cwd: root, stdout: 'inherit', stderr: 'inherit' });
  return result.exitCode;
}

function portHolders(port: number): number[] {
  if (process.platform === 'win32') {
    const result = Bun.spawnSync(['netstat.exe', '-ano', '-p', 'tcp'], { stdout: 'pipe', stderr: 'pipe' });
    if (result.exitCode !== 0) fail(`无法查询本机端口 ${port} 的占用情况`);
    const holders = new Set<number>();
    for (const line of result.stdout.toString().split('\n')) {
      const [protocol, local, , state, pid] = line.trim().split(/\s+/);
      if (protocol !== 'TCP' || !local?.endsWith(`:${port}`)) continue;
      if (state !== 'LISTENING') continue;
      const owner = Number(pid);
      if (Number.isInteger(owner) && owner > 0) holders.add(owner);
    }
    return [...holders];
  }
  const result = Bun.spawnSync(['lsof', '-ti', `tcp:${port}`, '-sTCP:LISTEN'], { stdout: 'pipe', stderr: 'pipe' });
  return new TextDecoder().decode(result.stdout).split('\n').map(line => Number(line.trim())).filter(value => Number.isInteger(value) && value > 0);
}

function samePatchHosts(patch: string): number[] {
  if (process.platform === 'win32') return [];
  const result = Bun.spawnSync(['ps', '-axo', 'pid=,command='], { stdout: 'pipe', stderr: 'pipe' });
  if (result.exitCode !== 0) return [];
  const needle = `--patch ${patch}`;
  const pids = new Set<number>();
  for (const line of new TextDecoder().decode(result.stdout).split('\n')) {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const cmd = match[2] ?? '';
    if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) continue;
    if (cmd.includes(needle)) pids.add(pid);
  }
  return [...pids];
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function freePort(port: number, replace: boolean, patch: string): Promise<void> {
  const holders = [...new Set([...portHolders(port), ...samePatchHosts(patch)])];
  if (holders.length === 0) return;
  if (!replace) {
    fail(`端口 ${port} 或同数据目录宿主已被 PID ${holders.join(', ')} 占用；先停掉它，或用 --replace 让脚本停掉再启动`);
  }
  for (const pid of holders) {
    try { process.kill(pid, 'SIGTERM'); } catch { /* already gone */ }
  }
  // Native sessions and container commands drain during graceful shutdown.
  // Wait for both port release AND process exit so no zombie host keeps writing to state.sqlite.
  for (let attempt = 0; attempt < 120; attempt += 1) {
    await Bun.sleep(250);
    if (portHolders(port).length === 0 && holders.every(pid => !isAlive(pid))) return;
  }
  const survivors = [...new Set([...portHolders(port), ...holders.filter(isAlive)])];
  for (const pid of survivors) {
    try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
  }
  for (let attempt = 0; attempt < 20; attempt += 1) {
    await Bun.sleep(100);
    if (portHolders(port).length === 0 && survivors.every(pid => !isAlive(pid))) return;
  }
  fail(`端口 ${port} 或旧宿主仍未退出，请手动确认 PID ${survivors.filter(isAlive).join(', ')}`);
}

/** Warn when sources are newer than the built plugin, the usual "why is nothing changing". */
function staleBuild(): boolean {
  if (!existsSync(resolve(root, 'dist/plugin.js'))) return true;
  const builtAt = statSync(resolve(root, 'dist/plugin.js')).mtimeMs;
  let newest = 0;
  for (const relative of new Bun.Glob('**/*.{ts,tsx,css,html}').scanSync({ cwd: resolve(root, 'src') })) {
    const path = resolve(root, 'src', relative);
    const time = statSync(path).mtimeMs;
    if (time > newest) newest = time;
  }
  return newest > builtAt;
}

const options = parseArgs(process.argv.slice(2));
let internalMarket: Awaited<ReturnType<typeof readInternalMarketConfig>> | undefined;
if (options.marketConfig) {
  try {
    if (statSync(options.marketConfig).isFile()) {
      const base = dirname(options.marketConfig);
      const profile = JSON.parse(readFileSync(options.marketConfig, 'utf8'));
      internalMarket = await readInternalMarketConfig({
        market: typeof profile.market === 'string' ? resolve(base, profile.market) : undefined,
        githubAuth: typeof profile.githubAuth === 'string' ? resolve(base, profile.githubAuth) : undefined,
      });
      if (!internalMarket) throw new Error('配置文件缺少 market 或 githubAuth');
      assertInternalMarketHosts(internalMarket.market, internalMarket.hosts, profile.internalTrustedHosts);
    } else {
      internalMarket = await readInternalMarketConfig({ market: resolve(options.marketConfig, 'market.json'), githubAuth: resolve(options.marketConfig, 'github-auth.json') });
      const trustedHosts = JSON.parse(readFileSync(resolve(options.marketConfig, 'trusted-hosts.json'), 'utf8'));
      assertInternalMarketHosts(internalMarket.market, internalMarket.hosts, trustedHosts);
    }
  } catch (error) { fail(`市场配置无效：${error instanceof Error ? error.message : String(error)}；现有宿主未停止。`); }
}
const patch = options.patch ?? ensureDevelopmentPatch(root);
if (!existsSync(patch)) fail(`patch 文件不存在：${patch}`);
const dsh = resolveDsh(options);
const node = resolveDevelopmentNode();
// `bun install` restores this checkout's own DSH package copies. Re-align the
// plugin's `@deepseek-ai/*` links with the active Web profile before building or
// replacing the host. The native controller relies on shared class identities.
try {
  assertNativeToolIdentity(node, dsh);
  const aligned = alignDshDeps(dsh, { checkoutRoot: root });
  if (aligned.repoint.length > 0) console.log(`start: 已把 ${aligned.repoint.length} 个 @deepseek-ai 依赖链接指向所选运行时`);
} catch (error) {
  fail(`运行时依赖检查失败：${error instanceof Error ? error.message : String(error)}`);
}
if (options.build && runShell(['bun', 'run', 'build']) !== 0) fail('构建失败，已停止启动');
else if (!options.build && staleBuild()) console.warn('start: src/ 比 dist/plugin.js 新，改动不会生效；加 --build 或先跑 bun run build');

const runtimePatch = await ensureDevelopmentRuntimePatch(root, dsh, patch, node, !options.dump, internalMarket, options.prepareTunnel);
if (!options.dump) await freePort(options.port, options.replace, patch);

// This private launcher option is set only by the disposable persona harness.
// Pass it to Node directly rather than NODE_OPTIONS, which would also affect
// unrelated Node children spawned by the host.
const personaPreload = process.env.WORKA_PERSONA_NODE_PRELOAD;
const argv = [node, ...(personaPreload ? ['--require', personaPreload] : []), dsh, '--profile', 'web', '--patch', patch, '--patch', runtimePatch, ...(options.dump ? ['--dump-config'] : ['--port', String(options.port), ...options.trustedHosts.flatMap(host => ['--trusted-host', host]), ...(options.open ? [] : ['--no-open'])])];
console.log(`start: Worka runtime root ${root}; workspace root ${options.cwd ?? root}`);
console.log(`start: ${argv.join(' ')}`);
const childEnv = { ...process.env, NODE_USE_SYSTEM_CA: process.env.NODE_USE_SYSTEM_CA ?? '1',
  ...(options.trustedHosts.length > 0 ? { WORKBENCH_TRUSTED_HOSTS: options.trustedHosts.join(',') } : {}) };
const child = Bun.spawn(argv, { cwd: options.cwd ?? root, stdio: ['inherit', 'inherit', 'inherit'], env: childEnv });
const exitCode = await child.exited;
console.log(`start: DSH PID ${child.pid} exited with code ${exitCode}`);
process.exit(exitCode);

import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {existsSync, readFileSync} from 'node:fs';
import {mkdir, writeFile, rm} from 'node:fs/promises';
import {dirname, join, resolve, sep} from 'node:path';
import {promisify} from 'node:util';
import type {PreviewComposePlan, PreviewProjectContext} from '../../sdk/runtime/src/preview-spec';
import type {PreviewRecord, PreviewCommandRunner} from '../preview';
import {PreviewFailure, asFailure, redact} from './failure';

const exec = promisify(execFile);
const OWNER = 'io.worka.preview.owner';
const SOURCE = 'io.worka.preview.source';
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 24);
interface ServiceConfig {depends_on?: Record<string, unknown>; container_name?: string; build?: string | {context?: string; dockerfile?: string}; ports?: Array<{host_ip?: string; published?: string; target: number; protocol?: string}>}
interface Container {Id: string; Created: string; Config: {Labels: Record<string, string>; Env?: string[]}; State: {Running: boolean; Status: string; ExitCode: number; Health?: {Status: string}}; NetworkSettings: {Ports: Record<string, Array<{HostIp: string; HostPort: string}> | null>}}

/** Only invocation identity and path interpolation are durable; no process/PID registry. */
export interface ComposeRun {
  context: string;
  project: string;
  owner: string;
  fingerprint: string;
  file: string;
  projectDirectory: string;
  env: Record<string, string>;
  timeoutMs: number;
  services: Record<string, {needs: string[]; fingerprint?: string}>;
  browserUrls?: PreviewComposePlan['compose']['browserUrls'];
}

// Old cleanup receipts predate service-level versions and retain their original identity.
const versionOf = (run: ComposeRun, name: string) => run.services[name]?.fingerprint ?? run.fingerprint;
const usesPath = (value: unknown, path: string): boolean => typeof value === 'string'
  ? value === path || value.startsWith(path + sep)
  : Array.isArray(value) ? value.some(item => usesPath(item, path))
  : value !== null && typeof value === 'object' && Object.values(value).some(item => usesPath(item, path));

export class ComposePreview {
  constructor(private readonly docker = 'docker', private readonly runner?: PreviewCommandRunner) {}

  receipt(runtime: string) {return join(runtime, 'compose', 'run.json');}
  read(runtime: string): ComposeRun | undefined {
    const path = this.receipt(runtime);
    return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : undefined;
  }

  sameTarget(a: ComposeRun, b: ComposeRun) {
    return a.context === b.context && a.project === b.project && a.owner === b.owner;
  }

  private async command(run: ComposeRun, args: string[], options: {compose?: boolean; signal?: AbortSignal; timeoutMs?: number} = {}) {
    try {
      return await (this.runner ?? exec)(this.docker, ['--context', run.context, ...(options.compose === false ? [] : ['compose', '--project-name', run.project, '--project-directory', run.projectDirectory, '--file', run.file]), ...args], {
        env: {...process.env, ...run.env}, signal: options.signal, timeout: options.timeoutMs ?? run.timeoutMs,
        cwd: run.projectDirectory, maxBuffer: 32 * 1024 * 1024,
      });
    } catch (error) {
      if (options.signal?.aborted) throw options.signal.reason;
      const stderr = redact(String((error as {stderr?: string}).stderr || ''), Infinity);
      const detail = (stderr + '\n' + redact(String((error as {stdout?: string}).stdout || ''), Infinity)).slice(-6000);
      const action = args.find(arg => ['config', 'up', 'down', 'stop', 'rm', 'logs', 'ps', 'inspect'].includes(arg)) ?? 'command';
      // Diagnostic categories guide recovery; they do not decide repair authority.
      const configuration = (error as {code?: string}).code === 'ENOENT' || /context .*not found|context .*does not exist|permission denied/i.test(detail);
      const engineUnavailable = !configuration && /Cannot connect to the Docker daemon|failed to connect to (?:the )?docker|dial (?:unix|tcp).*?(?:connection refused|no such file or directory)|error during connect:.*(?:EOF|broken pipe|connection reset)/i.test(detail);
      // A responsive daemon can still have a broken guest filesystem/network.
      // Match Docker's own setup diagnostic, not arbitrary build/application output.
      const engineNetworkFailure = !configuration
        && /(?:failed to create network|Failed to Setup IP tables|driver failed programming external connectivity)/i.test(detail)
        && /(?:iptables|ip6tables).*?(?:input\/output error|read-only file system)/is.test(detail);
      const engineFailure = engineUnavailable || engineNetworkFailure;
      const unavailable = configuration || engineFailure;
      const registryNetwork = /resolve image config|load metadata|failed to resolve source metadata|failed to authorize/i.test(detail) && /DeadlineExceeded|deadline exceeded|timeout|no such host|connection refused|network is unreachable/i.test(detail);
      throw new PreviewFailure(engineNetworkFailure ? `Docker 引擎网络异常（context: ${run.context}）；虚拟机无法执行网络配置` : engineUnavailable ? `Docker 引擎暂时不可连接（context: ${run.context}）` : configuration ? `Docker/Compose 配置不可用（context: ${run.context}）；请检查安装、context 和访问权限` : registryNetwork ? '容器镜像/构建工具源不可达，请检查源配置与网络' : `Compose ${action} 失败：${(stderr || detail).trim().slice(-500) || String(error)}`, {
        owner: unavailable || registryNetwork ? 'user' : 'project', retryable: engineFailure, step: engineFailure ? 'engine' : action === 'down' || action === 'stop' ? 'stop' : 'compose', log: detail,
      });
    }
  }

  async plan(dataRoot: string, noteId: string, key: string, raw: PreviewComposePlan, context: PreviewProjectContext, signal?: AbortSignal): Promise<ComposeRun> {
    if (!raw.compose.context?.trim() || !raw.compose.file) throw new PreviewFailure('Compose 需要明确的 context 和 file', {owner: 'project', step: 'plan'});
    const file = resolve(raw.compose.file);
    if (!existsSync(file)) throw new PreviewFailure(`Compose 文件不存在：${file}`, {owner: 'project', step: 'plan'});
    const owner = hash([resolve(dataRoot), noteId, key]);
    const env: Record<string, string> = {WORKA_PREVIEW_RUNTIME_DIR: context.runtimeDir};
    for (const [role, repo] of Object.entries(context.repos)) {
      if (!/^[A-Za-z0-9_]+$/.test(role)) throw new PreviewFailure('Compose 仓库角色只能使用字母、数字和下划线', {owner: 'project', step: 'plan'});
      const suffix = role.toUpperCase();
      if (env[`WORKA_PREVIEW_REPO_${suffix}`]) throw new PreviewFailure('Compose 仓库角色大小写冲突', {owner: 'project', step: 'plan'});
      env[`WORKA_PREVIEW_REPO_${suffix}`] = repo.dir;
      env[`WORKA_PREVIEW_COMMIT_${suffix}`] = repo.commit;
    }
    const run: ComposeRun = {context: raw.compose.context, project: `worka-${owner}`, owner, file,
      projectDirectory: resolve(raw.compose.projectDirectory ?? dirname(file)), env,
      timeoutMs: raw.compose.timeoutMs ?? 900_000, fingerprint: '', services: {}};
    if (raw.compose.browserUrls) {
      run.browserUrls = structuredClone(raw.compose.browserUrls);
      for (const variable of Object.keys(run.browserUrls)) {
        if (!/^WORKA_PREVIEW_BROWSER_[A-Z0-9_]+$/.test(variable)) throw new PreviewFailure('浏览器入口变量必须以 WORKA_PREVIEW_BROWSER_ 开头', {owner: 'project', step: 'plan'});
        env[variable] = `http://127.0.0.1:1/__worka_${variable}/`;
      }
    }
    // Resolve the captured input, not a second read of the author's mutable file.
    // Keep projectDirectory so relative build paths and env files retain their meaning.
    const source = readFileSync(file, 'utf8');
    const plans = join(context.runtimeDir, 'compose', 'plans');
    await mkdir(plans, {recursive: true});
    run.file = join(plans, `input-${hash(source)}.yaml`);
    await writeFile(run.file, source, {mode: 0o600});
    // Config is evaluated locally, without Docker daemon access or resolving secret env files.
    let resolved = (await this.command(run, ['config', '--format', 'json', '--no-env-resolution'], {signal})).stdout;
    // Only framework-assigned browser URLs remain late-bound; all other interpolation
    // and Compose includes/overrides are fixed for this pass.
    for (const variable of Object.keys(run.browserUrls ?? {})) resolved = resolved.replaceAll(env[variable]!, '${' + variable + '}');
    const config = JSON.parse(resolved) as {services: Record<string, ServiceConfig>};
    for (const [name, service] of Object.entries(config.services ?? {})) {
      if (service.container_name) throw new PreviewFailure(`Compose 服务 ${name} 不能使用固定 container_name`, {owner: 'project', step: 'plan'});
      for (const port of service.ports ?? []) {
        if (port.host_ip !== '127.0.0.1' || port.published && port.published !== '0') throw new PreviewFailure(`Compose 服务 ${name} 必须使用 127.0.0.1 动态宿主端口`, {owner: 'project', step: 'plan'});
      }
      const commits = Object.fromEntries(Object.entries(context.repos).filter(([, repo]) => usesPath(service, repo.dir)).map(([role, repo]) => [role, repo.commit]));
      run.services[name] = {needs: Object.keys(service.depends_on ?? {}),
        fingerprint: hash({service, commits, project: context.projectFingerprint})};
    }
    for (const surface of raw.surfaces) {
      const ports = config.services[surface.service]?.ports ?? [];
      if (!Number.isInteger(surface.port) || !ports.some(p => p.target === surface.port && (!p.protocol || p.protocol === 'tcp'))) throw new PreviewFailure(`Compose 入口 ${surface.name} 缺少可发布的容器 TCP 端口`, {owner: 'project', step: 'plan'});
    }
    const dependsOn = (consumer: string, target: string, seen = new Set<string>()): boolean => {
      if (seen.has(consumer)) return false;
      seen.add(consumer);
      return (run.services[consumer]?.needs ?? []).some(name => name === target || dependsOn(name, target, seen));
    };
    for (const entry of Object.values(run.browserUrls ?? {})) {
      const ports = config.services[entry.service]?.ports ?? [];
      if (!Number.isInteger(entry.port) || !ports.some(p => p.target === entry.port && (!p.protocol || p.protocol === 'tcp'))
        || !entry.consumers.length || entry.consumers.some(name => !run.services[name] || !dependsOn(name, entry.service))) {
        throw new PreviewFailure('浏览器入口必须指向已发布的依赖服务，并声明消费者 depends_on', {owner: 'project', step: 'plan'});
      }
    }
    run.fingerprint = hash({context: run.context, projectDirectory: run.projectDirectory, config, browserUrls: run.browserUrls, services: run.services});
    run.file = join(plans, `plan-${run.fingerprint}.json`);
    await writeFile(run.file, JSON.stringify(config), {mode: 0o600});
    return run;
  }

  private async containers(run: ComposeRun): Promise<Container[]> {
    // Query by deterministic Compose identity, then require our ownership label.
    const ids = (await this.command(run, ['ps', '--all', '--quiet', '--filter', `label=com.docker.compose.project=${run.project}`], {compose: false, timeoutMs: 20_000})).stdout.trim().split(/\s+/).filter(Boolean);
    if (!ids.length) return [];
    const containers: Container[] = JSON.parse((await this.command(run, ['inspect', ...ids], {compose: false, timeoutMs: 20_000})).stdout);
    if (containers.some(c => c.Config.Labels[OWNER] !== run.owner)) throw new PreviewFailure('Compose project 中存在归属不符的容器，保留现场', {owner: 'user', step: 'compose'});
    return containers;
  }

  /** A running consumer is not ready while its published dependency URL is stale. */
  private bindingsFresh(run: ComposeRun, containers: readonly Container[], needed: readonly string[]): boolean {
    return Object.entries(run.browserUrls ?? {}).every(([variable, entry]) => {
      const consumers = entry.consumers.filter(name => needed.includes(name));
      if (!consumers.length) return true;
      const target = containers.find(c => c.Config.Labels['com.docker.compose.service'] === entry.service);
      const bindings = target?.NetworkSettings.Ports[`${entry.port}/tcp`] ?? [];
      const binding = bindings.length === 1 && bindings[0].HostIp === '127.0.0.1' ? bindings[0] : undefined;
      const expected = binding && new URL(entry.path ?? '/', `http://127.0.0.1:${binding.HostPort}/`).href;
      return Boolean(expected && consumers.every(name => containers.find(c => c.Config.Labels['com.docker.compose.service'] === name)?.Config.Env?.includes(`${variable}=${expected}`)));
    });
  }

  async records(run: ComposeRun, serviceKey: (name: string) => string): Promise<PreviewRecord[]> {
    const containers = await this.containers(run);
    return containers.map(c => {
      const name = c.Config.Labels['com.docker.compose.service'];
      const binding = Object.values(c.NetworkSettings.Ports).find(p => p?.length)?.[0];
      // Engine.healthy consumes these records during both coordinator sweeps and
      // host restoration. Keep its readiness contract identical to start reuse.
      const healthy = c.State.Running && (!c.State.Health || c.State.Health.Status === 'healthy') && this.bindingsFresh(run, containers, [name]);
      return {key: serviceKey(name), cwd: run.projectDirectory, argv: [], url: `http://127.0.0.1:${binding?.HostPort ?? 0}/`,
        revision: c.Config.Labels[SOURCE] ?? '', executionId: c.Id, status: healthy ? 'ready' : c.State.Running ? 'starting' : 'failed',
        startedAt: Date.parse(c.Created), updatedAt: Date.now(), exitCode: c.State.ExitCode};
    });
  }

  async urls(run: ComposeRun, surfaces: PreviewComposePlan['surfaces'], allowMissing = false): Promise<Record<string, string>> {
    const containers = await this.containers(run);
    return Object.fromEntries(surfaces.map(s => {
      const c = containers.find(c => c.Config.Labels['com.docker.compose.service'] === s.service);
      // Planning precedes startup. A stopped container loses its dynamic port
      // mapping even when its source is unchanged; resolve it again after up.
      if (allowMissing && (!c || !c.State.Running || c.Config.Labels[SOURCE] !== versionOf(run, s.service))) return [s.name, ''];
      const bindings = c?.NetworkSettings.Ports[`${s.port}/tcp`] ?? [];
      if (bindings.length !== 1 || bindings[0].HostIp !== '127.0.0.1') throw new PreviewFailure(`入口 ${s.name} 没有唯一的 loopback 端口映射`, {owner: 'project', step: 'compose'});
      const url = new URL(s.path ?? '/', `http://127.0.0.1:${bindings[0].HostPort}/`);
      if (url.hostname !== '127.0.0.1' || url.port !== bindings[0].HostPort) throw new PreviewFailure(`入口 ${s.name} 必须使用本候选的端口`, {owner: 'project', step: 'plan'});
      return [s.name, url.href];
    }));
  }

  async start(runtime: string, run: ComposeRun, needed: string[], signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const previous = this.read(runtime);
    // Never replace the only teardown receipt while an old target may still be live.
    if (previous && !this.sameTarget(previous, run)) await this.stop(runtime, previous, []);
    signal?.throwIfAborted();
    let current = await this.containers(run);
    const fresh = (name: string) => this.bindingsFresh(run, current, [name]) && current.some(c => c.Config.Labels['com.docker.compose.service'] === name && c.Config.Labels[SOURCE] === versionOf(run, name) && c.State.Running && (!c.State.Health || c.State.Health.Status === 'healthy'));
    if (needed.every(fresh)) return;
    // Save the exact invocation before up, so interrupted starts can still be stopped.
    const dir = join(runtime, 'compose');
    await mkdir(dir, {recursive: true});
    const override = join(dir, 'owner.json');
    await writeFile(override, JSON.stringify({services: Object.fromEntries(Object.keys(run.services).map(name => [name, {labels: {[OWNER]: run.owner, [SOURCE]: versionOf(run, name)}}]))}), {mode: 0o600});
    const invocation = run;
    await writeFile(this.receipt(runtime), JSON.stringify(invocation), {mode: 0o600});
    // --file override is explicit and belongs to this invocation only.
    // The engine already supplies dependency-first closure order. Let Compose
    // build/start only the services that need work; repeated BuildKit exports
    // can change an image digest even when its source and cached layers did not.
    const env = {...invocation.env};
    for (const name of needed) {
      signal?.throwIfAborted();
      if (fresh(name)) continue;
      for (const [variable, entry] of Object.entries(run.browserUrls ?? {})) {
        if (!entry.consumers.includes(name)) continue;
        const urls = await this.urls(invocation, [{name: variable, service: entry.service, port: entry.port, path: entry.path}]);
        env[variable] = urls[variable];
      }
      const target = {...invocation, env: {...env}};
      await writeFile(this.receipt(runtime), JSON.stringify(target), {mode: 0o600});
      await this.command(target, ['--file', override, 'up', '--detach', '--build', '--no-deps', '--wait', '--wait-timeout', String(Math.ceil(run.timeoutMs / 1000)), name], {signal});
      current = await this.containers(run);
    }
  }

  async logs(runtime: string, run: ComposeRun, failure = false): Promise<string> {
    const output = await this.command(run, ['logs', '--no-color', ...(failure ? [] : ['--tail', '100'])], {timeoutMs: 20_000});
    const text = redact(output.stdout + output.stderr, Infinity);
    await mkdir(join(runtime, 'logs'), {recursive: true});
    await writeFile(join(runtime, 'logs', failure ? `compose-failure-${new Date().toISOString().replace(/[:.]/g, '-')}.log` : 'compose.log'), text, {mode: 0o600});
    return text;
  }

  async stop(runtime: string, run: ComposeRun, needed: string[], shutdown = false): Promise<void> {
    try {
      const containers = await this.containers(run);
      if (!needed.length) {
        // down removes this project's containers and network; images and volumes are retained.
        await this.command(run, ['down', '--remove-orphans', '--timeout', shutdown ? '1' : '10']);
        if ((await this.containers(run)).length) throw new PreviewFailure('Compose 停止后仍存在容器', {owner: 'user', step: 'stop'});
        await rm(this.receipt(runtime), {force: true});
      } else {
        const stopped = [...new Set(containers.map(c => c.Config.Labels['com.docker.compose.service']).filter(name => !needed.includes(name)))];
        if (stopped.length) {
          await this.command(run, ['stop', '--timeout', '10', ...stopped]);
          await this.command(run, ['rm', '--force', ...stopped]);
        }
      }
    } catch (error) {
      const failure = asFailure(error);
      throw new PreviewFailure(failure.message, {owner: failure.owner, retryable: failure.retryable, step: failure.step === 'engine' ? 'engine' : 'stop', log: failure.log, cause: failure});
    }
  }
}

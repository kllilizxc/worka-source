import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {closeSync, existsSync, openSync, readFileSync, readSync, realpathSync, statSync} from 'node:fs';
import {mkdir, writeFile} from 'node:fs/promises';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import type {PreviewCheck, PreviewComposePlan, PreviewPlan, PreviewPrepareStep, PreviewProjectContext} from '@dsh-workbench/runtime/internal';
import type {PreviewManager, PreviewRecord, PreviewCommandRunner} from '../preview';
import {PreviewFailure, asFailure, redact} from './failure';
import {allocatePorts, releasePorts, validPortRange} from './ports';
import {ensureWorkspace, removeCandidateWorkspaces, repositoryOf, runtimeDir, workspaceDir, type Workspace} from './workspaces';
import {ComposePreview, type ComposeRun} from './compose';

const exec = promisify(execFile);
/** Found by walking up, so it resolves from source (src/preview) and from the bundle (dist). */
function defaultRunner() {
  let dir = dirname(fileURLToPath(import.meta.url));
  const portable = join(dir, 'preview-runner.mjs');
  if (existsSync(portable)) return portable;
  for (let i = 0; i < 5; i++, dir = dirname(dir)) {
    for (const location of ['sdk/runtime/dist/preview-runner.mjs', 'sdk/runtime/src/preview-runner.mjs']) {
      const candidate = join(dir, location);
      if (existsSync(candidate)) return candidate;
    }
  }
  throw new Error('找不到预览项目运行器 sdk/runtime/dist/preview-runner.mjs');
}
const LIVE = new Set(['starting', 'ready', 'unknown']);

/** Explicit source for a configured project or a standalone command. */
export interface CandidateSource {
  readonly key: string;
  readonly title?: string;
  /** Current project module, or absent for a plain command. */
  readonly project?: string;
  readonly repos: Readonly<Record<string, {readonly repo: string; readonly commit: string}>>;
  readonly options?: Readonly<Record<string, unknown>>;
  /** Plain candidates: the command and page, `{port}` is framework-assigned. */
  readonly argv?: readonly string[];
  readonly url?: string;
  readonly readinessPath?: string;
  /** Standalone plain commands may run in an explicit local directory. */
  readonly cwd?: string;
}

export interface ResolvedService {
  readonly name: string;
  readonly key: string;
  readonly cwd: string;
  readonly command: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly url: string;
  readonly ready: {readonly kind: 'http' | 'tcp'; readonly path?: string; readonly timeoutMs: number};
  readonly needs: readonly string[];
  readonly fingerprint: string;
  readonly logPath: string;
}

export interface ResolvedSurface {readonly name: string; readonly title?: string; readonly service: string; readonly url: string}

export interface ResolvedPlan {
  readonly kind: 'project' | 'plain';
  readonly noteId: string;
  readonly key: string;
  readonly surfaces: readonly ResolvedSurface[];
  readonly services: ReadonlyMap<string, ResolvedService>;
  readonly prepare: readonly InstallStep[];
  readonly ports: Readonly<Record<string, number>>;
  readonly workspaces: Readonly<Record<string, Workspace>>;
  readonly context: PreviewProjectContext;
  readonly project?: string;
  readonly verifies: boolean;
  /** False for a naming-only plan: no workspace, no ports, URLs are placeholders. */
  readonly materialized: boolean;
  readonly compose?: {readonly run: ComposeRun; readonly surfaces: PreviewComposePlan['surfaces']};
}

interface InstallStep extends PreviewPrepareStep {
  /** Reuse an automatic install only after it completed for this Node ABI. */
  readonly installStamp?: {readonly path: string; readonly value: string};
}

export type EngineProgress = (event: {step: string; state: 'running' | 'completed' | 'failed'; label: string; detail?: string}) => void | Promise<void>;

export interface PreviewEngineOptions {
  readonly manager: Pick<PreviewManager, 'list' | 'start' | 'stop' | 'remove' | 'runCommand'>;
  readonly dataRoot: string;
  readonly registryDir?: string;
  readonly runner?: string;
  readonly docker?: string;
}

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 20);

/** Replaces `{{port:NAME}}` and `{{url:NAME}}`; collects names when ports are not assigned yet. */
function template(value: string, ports: Readonly<Record<string, number>> | undefined, names: Set<string>, owner: Map<string, string>): string {
  return value.replace(/\{\{(port|url):([^}]+)\}\}/g, (_match, kind: string, raw: string) => {
    const name = kind === 'url' ? owner.get(raw.trim()) ?? raw.trim() : raw.trim();
    names.add(name);
    const port = ports?.[name];
    if (!ports) return _match;
    if (port === undefined) throw new PreviewFailure(`端口 ${name} 未分配`, {owner: 'project'});
    return kind === 'url' ? `http://127.0.0.1:${port}` : String(port);
  });
}

/** `svc:<note>/<candidate>/<service>`, each part URI-encoded so names may contain ':'. */
export function serviceKey(noteId: string, key: string, service: string) {return `svc:${encodeURIComponent(noteId)}/${encodeURIComponent(key)}/${encodeURIComponent(service)}`;}

/**
 * Runs preview candidates from declarative plans. The engine owns workspaces,
 * ports, process start order, readiness, logs and teardown. Project modules
 * only describe services (see sdk/runtime/src/preview-spec.ts).
 */
export class PreviewEngine {
  private readonly compose: ComposePreview;
  constructor(private readonly options: PreviewEngineOptions) {this.compose = new ComposePreview(options.docker, options.manager.runCommand);}

  private get command(): PreviewCommandRunner {return this.options.manager.runCommand;}

  private get manager() {return this.options.manager;}
  get dataRoot() {return this.options.dataRoot;}

  /** Deletes the candidate's worktrees, registrations and runtime files. */
  async removeWorkspaces(noteId: string, key: string, repos: Readonly<Record<string, {repo: string}>>) {
    const items = await Promise.all(Object.entries(repos).map(async ([role, source]) => ({repo: await repositoryOf(source.repo).catch(() => source.repo), dir: workspaceDir(this.options.dataRoot, noteId, key, role)})));
    await removeCandidateWorkspaces(this.options.dataRoot, noteId, key, items);
  }

  /** Candidate repository roles are explicit; local plain commands keep their own directory. */
  static async sourceOf(candidate: {key: string; title?: string; cwd?: string; adapter?: string; argv?: readonly string[]; url?: string; readinessPath?: string; repos?: Record<string, {repo: string; commit: string}>; options?: Record<string, unknown>}): Promise<CandidateSource> {
    const project = candidate.adapter ? projectModule(candidate.adapter, candidate.cwd) : undefined;
    return {key:candidate.key,title:candidate.title,project,repos:{...candidate.repos},options:candidate.options,
      argv:candidate.argv?.length ? candidate.argv : undefined,url:candidate.url || undefined,readinessPath:candidate.readinessPath,
      ...(!project && candidate.cwd ? {cwd:candidate.cwd} : {})};
  }

  async projectInfo(project: string, signal?: AbortSignal): Promise<{name: string; version: 3; fingerprint: string; repos: Record<string, {required?: boolean}>; portRange?: {base: number; size: number}; verify: boolean}> {
    return this.runProject(project, 'info', {context: {}}, 15_000, signal);
  }

  private async runProject<T>(project: string, operation: string, input: unknown, timeout: number, signal?: AbortSignal): Promise<T> {
    if (!existsSync(project)) throw new PreviewFailure(`预览项目模块不存在：${project}`, {owner: 'project'});
    let stdout = '';
    try {
      stdout = (await this.command(process.execPath, [this.options.runner ?? defaultRunner(), project, operation], {timeout, maxBuffer: 16 * 1024 * 1024, cwd: dirname(project), input: JSON.stringify(input), signal})).stdout;
    } catch (error) {
      signal?.throwIfAborted();
      stdout = (error as {stdout?: string}).stdout ?? '';
      if (!stdout.trim()) throw new PreviewFailure(`预览项目 ${operation} 执行失败：${redact(String((error as {stderr?: string}).stderr || error)).slice(0, 2000)}`, {owner: 'project', step: operation});
    }
    const line = stdout.trim().split('\n').filter(Boolean).pop() ?? '';
    let parsed: {ok: boolean; result?: T; error?: string};
    try {parsed = JSON.parse(line);} catch {throw new PreviewFailure(`预览项目 ${operation} 输出不是 JSON：${redact(line).slice(0, 300)}`, {owner: 'project', step: operation});}
    if (!parsed.ok) throw new PreviewFailure(`预览项目 ${operation} 失败：${redact(parsed.error ?? '')}`, {owner: 'project', step: operation});
    return parsed.result as T;
  }

  /** Records of this candidate's services currently held by the process manager. */
  async records(noteId: string, key: string): Promise<PreviewRecord[]> {
    const run = this.compose.read(runtimeDir(this.dataRoot, noteId, key));
    if (run) return this.compose.records(run, name => serviceKey(noteId, key, name));
    return this.nativeRecords(noteId, key);
  }

  private async nativeRecords(noteId: string, key: string): Promise<PreviewRecord[]> {
    const prefix = serviceKey(noteId, key, '');
    return (await this.manager.list()).map(row => row.value).filter(record => record.key.startsWith(prefix));
  }

  /** `materialize: false` names surfaces without touching any repository (nothing will start). */
  async plan(noteId: string, source: CandidateSource, options: {materialize?: boolean; signal?: AbortSignal} = {}): Promise<ResolvedPlan> {
    const materialize = options.materialize !== false;
    const runtime = runtimeDir(this.options.dataRoot, noteId, source.key);
    if (materialize) await mkdir(runtime, {recursive: true});
    const workspaces: Record<string, Workspace> = {};
    for (const [role, repo] of Object.entries(source.repos)) {
      const dir = workspaceDir(this.options.dataRoot, noteId, source.key, role);
      workspaces[role] = materialize ? await ensureWorkspace(dir, repo, {runCommand: this.command, signal: options.signal}) : {dir, commit: repo.commit, repo: repo.repo};
    }
    const context: PreviewProjectContext = {
      key: source.key, title: source.title, options: source.options ?? {}, local: {}, runtimeDir: runtime,
      repos: Object.fromEntries(Object.entries(workspaces).map(([role, w]) => [role, {dir: w.dir, commit: w.commit, repo: w.repo}])),
    };
    let kind: ResolvedPlan['kind'];
    let raw: PreviewPlan;
    let range: {base: number; size: number} | undefined;
    let verifies = false;
    if (source.project) {
      kind = 'project';
      const info = await this.projectInfo(source.project, options.signal);
      (context as {projectFingerprint?: string}).projectFingerprint = info.fingerprint;
      for (const [role, spec] of Object.entries(info.repos)) if (spec.required && !workspaces[role]) {
        throw new PreviewFailure(`候选缺少必需仓库 repos.${role}（项目 ${info.name}）`, {owner: 'project', step: 'plan'});
      }
      range = info.portRange && validPortRange(info.portRange) ? info.portRange : undefined;
      verifies = info.verify;
      raw = await this.runProject<PreviewPlan>(source.project, 'plan', {context}, 30_000, options.signal);
    } else {
      kind = 'plain';
      const main = workspaces.main ?? Object.values(workspaces)[0] ?? (source.cwd ? {dir:source.cwd,commit:'',repo:source.cwd} : undefined);
      if (!main || !source.argv?.length || !source.url) throw new PreviewFailure('普通候选需要仓库来源、启动命令和 URL', {owner: 'project', step: 'plan'});
      const toPort = (value: string) => value.replaceAll('{port}', '{{port:app}}');
      const url = new URL(toPort(source.url).replace('{{port:app}}', '1'));
      raw = {
        surfaces: [{name: '', service: 'app', path: `${url.pathname}${url.search}`}],
        services: [{name: 'app', cwd: main.dir, command: source.argv.map(toPort), ready: {http: source.readinessPath ?? url.pathname, timeoutMs: 120_000}}],
      };
      if (!source.url.includes('{port}')) {
        const fixed = Number(new URL(source.url).port);
        raw = {...raw, services: raw.services.map(s => ({...s, port: 'app'}))};
        (context as {ports?: Record<string, number>}).ports = {app: fixed};
      }
    }
    return this.resolve(kind, noteId, source, raw, context, workspaces, range, verifies, materialize, options.signal);
  }

  private async resolve(kind: ResolvedPlan['kind'], noteId: string, source: CandidateSource, raw: PreviewPlan, context: PreviewProjectContext, workspaces: Record<string, Workspace>, range: {base: number; size: number} | undefined, verifies: boolean, materialize = true, signal?: AbortSignal): Promise<ResolvedPlan> {
    if ('compose' in raw) {
      if (!Array.isArray(raw.surfaces) || !raw.surfaces.length) throw new PreviewFailure('Compose 预览计划需要至少一个入口', {owner: 'project', step: 'plan'});
      if (!materialize) return {kind, noteId, key: source.key, surfaces: raw.surfaces.map(s => ({...s, url: ''})), services: new Map(), prepare: [], ports: {}, workspaces, context, project: source.project, verifies, materialized: false};
      const run = await this.compose.plan(this.dataRoot, noteId, source.key, raw, context, signal);
      const urls = await this.compose.urls(run, raw.surfaces, true);
      const services = new Map<string, ResolvedService>(Object.entries(run.services).map(([name, spec]) => [name, {
        name, key: serviceKey(noteId, source.key, name), cwd: context.runtimeDir, command: [], url: '',
        ready: {kind: 'tcp', timeoutMs: run.timeoutMs}, needs: spec.needs, fingerprint: spec.fingerprint!,
        logPath: join(context.runtimeDir, 'logs', 'compose.log'),
      }]));
      const ports = Object.fromEntries(Object.entries(urls).filter(([, url]) => url).map(([name, url]) => [name, Number(new URL(url).port)]));
      return {kind, noteId, key: source.key, surfaces: raw.surfaces.map(s => ({...s, url: urls[s.name]})), services,
        prepare: raw.prepare ?? [], ports, workspaces, context: {...context, ports, urls, compose: {file: run.file, context: run.context}}, project: source.project, verifies,
        materialized: true, compose: {run, surfaces: raw.surfaces}};
    }
    if (!Array.isArray(raw?.services) || !Array.isArray(raw?.surfaces) || !raw.surfaces.length) throw new PreviewFailure('预览计划需要 services 和至少一个 surface', {owner: 'project', step: 'plan'});
    const owner = new Map(raw.services.map(s => [s.name, s.port ?? s.name]));
    const names = new Set<string>(owner.values());
    const seen = new Set<string>();
    for (const service of raw.services) {
      if (!service.name || seen.has(service.name)) throw new PreviewFailure(`服务名缺失或重复：${service.name}`, {owner: 'project', step: 'plan'});
      seen.add(service.name);
      for (const need of service.needs ?? []) if (!owner.has(need)) throw new PreviewFailure(`服务 ${service.name} 依赖未声明的服务 ${need}`, {owner: 'project', step: 'plan'});
      for (const value of [...service.command, ...Object.values(service.env ?? {}), service.cwd]) template(value, undefined, names, owner);
    }
    for (const step of raw.prepare ?? []) for (const value of [...step.command, ...Object.values(step.env ?? {})]) template(value, undefined, names, owner);
    for (const surface of raw.surfaces) if (!owner.has(surface.service)) throw new PreviewFailure(`入口 ${surface.name} 指向未声明的服务 ${surface.service}`, {owner: 'project', step: 'plan'});
    const fixed = (context as {ports?: Record<string, number>}).ports;
    let ports: Record<string, number>;
    if (fixed) ports = fixed;
    else if (!materialize) ports = Object.fromEntries([...names].map(name => [name, 0]));
    else {
      const live = (await this.records(noteId, source.key)).filter(r => LIVE.has(r.status));
      const owned = new Set(live.map(r => Number(new URL(r.url).port)));
      ports = await allocatePorts(`${noteId}:${source.key}`, [...names].sort(), {range, owned, registryDir: this.options.registryDir});
    }
    const commits = Object.fromEntries(Object.entries(workspaces).map(([role, w]) => [role, w.commit]));
    const fill = (value: string) => template(value, ports, new Set(), owner);
    const services = new Map<string, ResolvedService>();
    for (const service of raw.services) {
      const port = ports[owner.get(service.name)!];
      const command = service.command.map(fill);
      const env = service.env ? Object.fromEntries(Object.entries(service.env).map(([k, v]) => [k, fill(String(v))])) : undefined;
      const cwd = fill(service.cwd);
      const ready = service.ready?.tcp ? {kind: 'tcp' as const, timeoutMs: service.ready.timeoutMs ?? 300_000} : {kind: 'http' as const, path: service.ready?.http ?? '/', timeoutMs: service.ready?.timeoutMs ?? 120_000};
      services.set(service.name, {
        name: service.name, key: serviceKey(noteId, source.key, service.name), cwd, command, env,
        url: `http://127.0.0.1:${port}/`, ready, needs: service.needs ?? [],
        fingerprint: hash({cwd, command, env, ready, commits, project: context.projectFingerprint}),
        logPath: join(context.runtimeDir, 'logs', `${service.name.replace(/[^A-Za-z0-9._-]+/g, '_')}.log`),
      });
    }
    const surfaces = raw.surfaces.map(surface => ({name: surface.name, title: surface.title, service: surface.service, url: new URL(fill(surface.path ?? '/'), services.get(surface.service)!.url).href}));
    const prepare = (raw.prepare ?? []).map(step => ({...step, cwd: fill(step.cwd), command: step.command.map(fill), env: step.env && Object.fromEntries(Object.entries(step.env).map(([k, v]) => [k, fill(String(v))]))}));
    return {kind, noteId, key: source.key, surfaces, services, prepare: [...autoInstall(workspaces, raw.prepare ?? []), ...prepare], ports, workspaces,
      context: {...context, ports, urls: Object.fromEntries(surfaces.map(s => [s.name, s.url]))}, project: source.project, verifies, materialized: materialize};
  }

  async check(plan: ResolvedPlan, signal?: AbortSignal): Promise<PreviewCheck[]> {
    if (plan.kind !== 'project' || !plan.project) return [];
    const checks = await this.runProject<PreviewCheck[]>(plan.project, 'check', {context: plan.context}, 180_000, signal);
    return Array.isArray(checks) ? checks : [];
  }

  async prepare(plan: ResolvedPlan, onStep?: EngineProgress, signal?: AbortSignal): Promise<void> {
    for (const step of plan.prepare) {
      signal?.throwIfAborted();
      if (step.installStamp) {
        const {path, value} = step.installStamp;
        if (existsSync(join(step.cwd, 'node_modules')) && existsSync(path) && readFileSync(path, 'utf8') === value) continue;
      } else if (step.unless && existsSync(resolve(step.cwd, step.unless))) continue;
      await onStep?.({step: `prepare:${step.name}`, state: 'running', label: step.name});
      const run = (command: readonly string[]) => this.command(command[0]!, command.slice(1), {signal, cwd: step.cwd, timeout: step.timeoutMs ?? 600_000, maxBuffer: 32 * 1024 * 1024, env: {NODE_USE_SYSTEM_CA: '1', ...process.env, ...step.env}});
      const output = (error: unknown) => redact(String((error as {stderr?: string}).stderr || '') + '\n' + String((error as {stdout?: string}).stdout || error), Infinity);
      try {
        await run(step.command);
        if (step.installStamp) {
          await mkdir(dirname(step.installStamp.path), {recursive: true});
          await writeFile(step.installStamp.path, step.installStamp.value);
        }
      } catch (error) {
        signal?.throwIfAborted();
        const text = output(error);
        const detail = text.slice(-3000);
        await onStep?.({step: `prepare:${step.name}`, state: 'failed', label: step.name, detail: lastError(text) ?? detail.slice(-300)});
        if (LOCKFILE_DRIFT.test(text)) throw new PreviewFailure(`准备步骤失败：${step.name}（锁文件与 package.json 不一致，请更新候选仓库的锁文件）`, {owner: 'project', log: detail, step: `prepare:${step.name}`});
        if (REGISTRY_AUTH.test(text)) throw new PreviewFailure(`准备步骤失败：${step.name}（包源认证失败 401：${lastError(text) ?? '请检查 ~/.npmrc 凭据或启动配置'}）`, {owner: 'user', log: detail, step: `prepare:${step.name}`});
        // Network words identify a symptom; project configuration can cause it too.
        // The category does not prevent a user-authorized diagnosis.
        const network = NETWORK.test(text);
        throw new PreviewFailure(network ? `准备步骤失败：${step.name}（依赖源或网络不可达）` : `准备步骤失败：${step.name}：${lastError(text) ?? '见日志'}`,
          {owner: network ? 'user' : 'project', retryable: network, log: detail, step: `prepare:${step.name}`});
      }
      await onStep?.({step: `prepare:${step.name}`, state: 'completed', label: step.name});
    }
  }

  /** Services a surface depends on, dependencies first. */
  closure(plan: ResolvedPlan, surfaces: Iterable<string>): string[] {
    const order: string[] = [];
    const visit = (name: string, path: string[]) => {
      if (order.includes(name)) return;
      if (path.includes(name)) throw new PreviewFailure(`服务依赖存在循环：${[...path, name].join(' → ')}`, {owner: 'project', step: 'plan'});
      for (const need of plan.services.get(name)?.needs ?? []) visit(need, [...path, name]);
      order.push(name);
    };
    for (const surface of surfaces) {
      const entry = plan.surfaces.find(s => s.name === surface);
      if (!entry) throw new PreviewFailure(`项目没有入口：${surface}`, {owner: 'project', step: 'plan'});
      visit(entry.service, []);
    }
    return order;
  }

  /** Every required service must exist at this plan's version, not just the survivors. */
  healthy(plan: ResolvedPlan, surfaces: Iterable<string>, records: readonly PreviewRecord[]): boolean {
    return this.closure(plan, surfaces).every(name => {
      const service = plan.services.get(name)!;
      return records.some(r => r.key === service.key && r.status === 'ready' && r.revision === service.fingerprint);
    });
  }

  /** Starts every service of the surfaces; independent services start in parallel. */
  async start(plan: ResolvedPlan, surfaces: readonly string[], onStep?: EngineProgress, signal?: AbortSignal): Promise<void> {
    if (plan.compose) {
      await onStep?.({step: 'compose', state: 'running', label: '构建并启动 Compose 服务'});
      try {
        await this.compose.start(plan.context.runtimeDir, plan.compose.run, this.closure(plan, surfaces), signal);
        const selected = plan.compose.surfaces.filter(s => surfaces.includes(s.name));
        const urls = await this.compose.urls(plan.compose.run, selected);
        for (const surface of plan.surfaces) if (urls[surface.name]) (surface as {url: string}).url = urls[surface.name];
        Object.assign(plan.context.urls!, urls);
        Object.assign(plan.ports, Object.fromEntries(Object.entries(urls).map(([name, url]) => [name, Number(new URL(url).port)])));
        await this.compose.logs(plan.context.runtimeDir, this.compose.read(plan.context.runtimeDir) ?? plan.compose.run);
        await onStep?.({step: 'compose', state: 'completed', label: 'Compose 服务已启动'});
      } catch (error) {
        const log = await this.compose.logs(plan.context.runtimeDir, this.compose.read(plan.context.runtimeDir) ?? plan.compose.run, true).catch(() => '');
        if (signal?.aborted) throw signal.reason;
        const failure = asFailure(error);
        await onStep?.({step: 'compose', state: 'failed', label: 'Compose 启动失败', detail: failure.message});
        // Existing container logs can describe an older application failure. Keep
        // the current infrastructure failure authoritative during engine recovery.
        // Container logs explain a runtime exit/health failure, not a failed
        // build or configuration command (whose containers may still be old).
        const runtimeFailure = /container \S+ (?:exited \(\d+\)|is unhealthy)|dependency failed to start/i.test(failure.message);
        throw new PreviewFailure(runtimeFailure ? lastError(log) ?? failure.message : failure.message, {owner: failure.owner, retryable: failure.retryable, step: failure.step,
          log: failure.step === 'engine' ? failure.log : [failure.log, log].filter(Boolean).join('\n'), cause: failure});
      }
      return;
    }
    await this.reapOrphans(plan);
    const needed = this.closure(plan, surfaces);
    const started = new Map<string, Promise<void>>();
    // Cancelling interrupts readiness waits instead of letting them run to their deadline.
    const cancel = () => {for (const name of started.keys()) void this.manager.stop(plan.services.get(name)!.key).catch(() => undefined);};
    signal?.addEventListener('abort', cancel, {once: true});
    const launch = (name: string): Promise<void> => {
      const existing = started.get(name);
      if (existing) return existing;
      const service = plan.services.get(name)!;
      const promise = (async () => {
        await Promise.all(service.needs.map(launch));
        signal?.throwIfAborted();
        await onStep?.({step: `service:${name}`, state: 'running', label: `启动 ${name}`});
        try {
          await this.manager.start({
            key: service.key, noteId: plan.noteId, cwd: service.cwd, argv: service.command, url: service.url, revision: service.fingerprint,
            readinessPath: service.ready.path, readinessTimeoutMs: service.ready.timeoutMs, readiness: service.ready.kind, logPath: service.logPath, audit: false,
            ...(service.env ? {env: service.env} : {}),
          });
        } catch (error) {
          const record = (error as {preview?: {value: PreviewRecord}}).preview?.value;
          const message = error instanceof Error ? error.message : String(error);
          const busy = /already in use/.test(message);
          // Host capacity or spawn trouble is Worka's own problem, never the project's.
          const capacity = !record && /limit|capacity|EAGAIN|EMFILE|ENOMEM|spawn/i.test(message);
          // Only this launch's output: the file keeps earlier launches for diagnosis.
          const full = currentLaunch(logTail(service.logPath)) || redact(record?.log ?? '');
          const cause = lastError(full);
          await onStep?.({step: `service:${name}`, state: 'failed', label: `启动 ${name}`, detail: cause ?? message});
          throw new PreviewFailure(busy ? `服务 ${name} 的端口被其他进程占用` : capacity ? `服务 ${name} 暂时无法启动：${message}` : `服务 ${name} 未能就绪：${cause ?? message}`, {
            // A start failure gets one automatic retry before anyone repairs code: many are transient.
            owner: busy || capacity ? 'framework' : 'project', retryable: true, log: full.slice(-6000), step: `service:${name}`,
          });
        }
        await onStep?.({step: `service:${name}`, state: 'completed', label: `启动 ${name}`});
      })();
      started.set(name, promise);
      return promise;
    };
    const results = await Promise.allSettled(needed.map(launch));
    signal?.removeEventListener('abort', cancel);
    signal?.throwIfAborted();
    const failed = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
    if (failed) throw asFailure(failed.reason);
  }

  /** Stops services no longer needed by `keep` surfaces (all when empty). */
  async stop(noteId: string, key: string, plan: ResolvedPlan | undefined, keep: readonly string[], shutdown = false): Promise<void> {
    const runtime = runtimeDir(this.dataRoot, noteId, key);
    const run = this.compose.read(runtime);
    const errors: unknown[] = [];
    const composeStop = (async () => {if (run && !shutdown) {
      if (!shutdown) await this.compose.logs(runtime, run).catch(() => undefined);
      const sameTarget = plan?.compose && this.compose.sameTarget(run, plan.compose.run);
      try {await this.compose.stop(runtime, run, sameTarget && keep.length ? this.closure(plan!, keep) : [], shutdown);}
      catch (error) {errors.push(error);}
    }})();
    const needed = new Set(plan && !plan.compose && keep.length ? this.closure(plan, keep) : []);
    const records = await this.nativeRecords(noteId, key);
    const prefix = serviceKey(noteId, key, '');
    // Dependents stop before what they depend on.
    const order = plan ? [...plan.services.keys()].reverse() : [];
    const names = [...new Set([...order, ...records.map(r => decodeURIComponent(r.key.slice(prefix.length)))])];
    const stopNative = async (name: string) => {
      if (needed.has(name)) return;
      const record = records.find(r => r.key === serviceKey(noteId, key, name));
      if (!record) return;
      try {
        if (record.status === 'unknown') await this.reap(record);
        else await this.manager.stop(record.key);
        await this.manager.remove(record.key);
      } catch (error) {errors.push(error);}
    };
    // Shutdown shares DSH's bounded exit window. Start all releases immediately.
    if (shutdown) await Promise.all(names.map(stopNative));
    else for (const name of names) await stopNative(name);
    await composeStop;
    if (!(shutdown && run) && !keep.length && !errors.length) try {await releasePorts(`${noteId}:${key}`, this.options.registryDir);} catch (error) {errors.push(error);}
    if (errors.length) {
      const failures = errors.map(error => asFailure(error));
      throw new PreviewFailure('预览资源未完全释放：' + failures.map(f => f.message).join('；'), {
        owner: failures.some(f => f.owner === 'user') ? 'user' : failures[0]!.owner, retryable: failures.some(f => f.retryable),
        step: failures.some(f => f.step === 'engine') ? 'engine' : 'stop', cause: new AggregateError(errors),
      });
    }
  }

  async verify(plan: ResolvedPlan, surface: string, signal?: AbortSignal): Promise<PreviewCheck[]> {
    if (plan.kind !== 'project' || !plan.project || !plan.verifies) return [];
    const checks = await this.runProject<PreviewCheck[]>(plan.project, 'verify', {context: plan.context, surface}, 300_000, signal);
    return Array.isArray(checks) ? checks : [];
  }

  /** After a host crash a service may still run without a handle; stop it if it is provably ours. */
  private async reapOrphans(plan: ResolvedPlan) {
    for (const record of await this.records(plan.noteId, plan.key)) if (record.status === 'unknown') {
      await this.reap(record);
      await this.manager.remove(record.key).catch(() => undefined);
    }
  }

  private async reap(record: PreviewRecord) {
    const port = Number(new URL(record.url).port);
    const pid = await listenerPid(port);
    if (!pid) return;
    const cwd = await cwdOf(pid);
    const roots = [join(this.options.dataRoot, 'preview'), record.cwd].map(root => existsSync(root) ? realpathSync(root) : root);
    if (!cwd || !roots.some(root => cwd === root || cwd.startsWith(root + '/'))) return;
    for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
      try {process.kill(-pid, signal);} catch {try {process.kill(pid, signal);} catch {/* gone */}}
      for (let i = 0; i < 50 && await listenerPid(port) === pid; i++) await new Promise(r => setTimeout(r, 100));
      if (await listenerPid(port) !== pid) return;
    }
    throw new PreviewFailure(`旧预览进程 ${pid} 未能退出`, {owner: 'framework', retryable: true, step: 'stop'});
  }
}

/** A v1 adapter `x.mjs` upgraded with a sibling `x.config.mjs` uses the new contract. */
export function projectModule(adapter: string, cwd?: string): string {
  return resolve(cwd ?? '.', adapter);
}

const LOCKFILE_DRIFT = /ERR_PNPM_OUTDATED_LOCKFILE|ERR_PNPM_LOCKFILE|Cannot install with ["']frozen-lockfile["']|npm ci` can only install|are in sync|lockfile needs to be updated|Your lockfile needs to be updated/i;
const REGISTRY_AUTH = /ERR_PNPM_FETCH_401|\bE401\b|\b401\b.*(?:npm|registry|fetch|GET\s+https?:)/i;
const NETWORK = /ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ERR_SOCKET|socket hang up|network request failed/i;

/** Default dependency preparation for Node workspaces. */
function autoInstall(workspaces: Record<string, Workspace>, declared: readonly PreviewPrepareStep[]): InstallStep[] {
  const steps: InstallStep[] = [];
  for (const [role, w] of Object.entries(workspaces)) {
    if (declared.some(step => resolve(step.cwd) === resolve(w.dir))) continue;
    const at = (file: string) => existsSync(join(w.dir, file));
    if (!at('package.json')) continue;
    const lock = ['pnpm-lock.yaml', 'bun.lock', 'bun.lockb', 'yarn.lock', 'package-lock.json'].find(at);
    const command = lock === 'pnpm-lock.yaml' ? ['pnpm', 'install', '--frozen-lockfile', '--prefer-offline']
      : lock === 'bun.lock' || lock === 'bun.lockb' ? ['bun', 'install', '--frozen-lockfile']
      : lock === 'yarn.lock' ? ['yarn', 'install', '--frozen-lockfile', '--prefer-offline']
      : lock === 'package-lock.json' ? ['npm', 'ci', '--prefer-offline', '--no-audit', '--no-fund'] : undefined;
    if (command && lock) {
      const value = `${process.platform}/${process.arch}/${process.versions.modules}`;
      steps.push({name: `安装依赖 · ${role}`, cwd: w.dir, command, timeoutMs: 900_000,
        installStamp: {path: join(w.dir, 'node_modules', '.worka-preview-install'), value}});
    }
  }
  return steps;
}

/** The most specific cause: the deepest `Caused by`, else the last error line. */
function lastError(log: string): string | undefined {
  const lines = log.split('\n').map(line => line.trim()).filter(Boolean);
  const caused = lines.filter(line => line.startsWith('Caused by:')).at(-1);
  if (caused) return caused.slice(0, 400);
  return lines.filter(line => /^(Error|error|ERROR|Exception|FATAL|\[ERR|ERR_)|Error:|Exception:/.test(line) && !/^\[ERROR\] ?(To see|Re-run|For more|\[Help|$)/.test(line)).at(-1)?.slice(0, 400);
}

/** PreviewManager marks every launch with `--- <ISO time> <command>`. */
function currentLaunch(log: string): string {
  const start = log.lastIndexOf('\n--- ');
  return start >= 0 ? log.slice(start + 1) : log;
}

function logTail(path: string, bytes = 256 * 1024): string {
  try {
    const size = statSync(path).size;
    const fd = openSync(path, 'r');
    try {const buffer = Buffer.alloc(Math.min(bytes, size)); readSync(fd, buffer, 0, buffer.length, size - buffer.length); return redact(buffer.toString('utf8'), Infinity);}
    finally {closeSync(fd);}
  } catch {return '';}
}

async function listenerPid(port: number): Promise<number | undefined> {
  try {
    const {stdout} = await exec('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], {timeout: 5000});
    const pid = Number(stdout.trim().split('\n')[0]);
    return Number.isInteger(pid) && pid > 0 ? pid : undefined;
  } catch {return undefined;}
}

async function cwdOf(pid: number): Promise<string | undefined> {
  try {
    const {stdout} = await exec('lsof', ['-p', String(pid), '-a', '-d', 'cwd', '-Fn'], {timeout: 5000});
    return stdout.split('\n').find(line => line.startsWith('n'))?.slice(1);
  } catch {return undefined;}
}

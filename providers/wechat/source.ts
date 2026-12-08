import { constants } from 'node:fs';
import { access, lstat, readFile, mkdir, writeFile, rename, rm } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { homedir } from 'node:os';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import { OperationRejectedError, type ManagedProcess, type RuntimeHost, type WeChatProcessRecord } from '@realiz3r/worka/host';
import type { WeChatBootstrapDiagnostic, WeChatBootstrapProgress, WeChatBootstrapReasonCode, WeChatBootstrapSpawner } from '@realiz3r/worka/host';

export type BootstrapFailureStage = WeChatBootstrapDiagnostic['stage'];
export type BootstrapFailureType = 'permission_denied' | 'not_found' | 'timeout' | 'cancelled' | 'host_rejected'
  | 'nonzero_exit' | 'signal_exit' | 'config_missing' | 'config_invalid' | 'preflight_failed' | 'bootstrap_failed' | 'unknown';
export type BootstrapSystemCode = 'EACCES' | 'EPERM' | 'ENOENT' | 'ETIMEDOUT';
export type BootstrapSignal = 'SIGABRT' | 'SIGALRM' | 'SIGBUS' | 'SIGFPE' | 'SIGHUP' | 'SIGILL' | 'SIGINT'
  | 'SIGKILL' | 'SIGPIPE' | 'SIGQUIT' | 'SIGSEGV' | 'SIGTERM' | 'SIGTRAP' | 'SIGUSR1' | 'SIGUSR2';
/** Safe, allow-listed process facts only; never contains command, env, paths, or tool output. */
export type BootstrapDiagnostic = WeChatBootstrapDiagnostic;
export type Issue = { code: string; message: string; phase: string; diagnostic?: BootstrapDiagnostic };
export class WeChatError extends OperationRejectedError {
  constructor(readonly wechatCode: string, message: string, readonly phase: string, readonly diagnostic?: BootstrapDiagnostic) {
    super(message);
    this.name = 'WeChatError';
  }
}
export function issue(error: unknown): Issue {
  if (error instanceof WeChatError) return { code: error.wechatCode, message: error.message, phase: error.phase,
    ...(error.diagnostic ? { diagnostic: error.diagnostic } : {}) };
  return { code: 'wechat_failure', message: error instanceof Error ? error.message : String(error), phase: 'read' };
}
export type RuntimeConfig = { python: string; project: string; cli: string; wcdb: string; metadata_state: string; key_config: string };
export type Inspection = { configFile: string; runtimeInstalled: boolean; keyConfig: string; fingerprint?: string; bootstrapVerificationPending?: boolean; issue?: Issue };
export type ReadResult = { identity: string; data: Record<string, unknown> };
export type ReadTool = 'status' | 'sessions' | 'timeline' | 'read_events' | 'read_attachments' | 'authorize_data';
export function appDataAccessRequired(value: Issue | undefined): boolean {
  return value?.code === 'app_data_access_required' || value?.code === 'app_data_access_cancelled';
}
const appDataAccessMessage = '同步已暂停，缓存仍可查看。点击恢复，允许 Worka 只读访问当前微信账号的数据目录。';
export type WxkeyBootstrapInvocation = { command: string; args: string[]; keyConfig: string; env: Record<string, string> };
export type WxkeyBootstrapExecutor = (invocation: WxkeyBootstrapInvocation, signal: AbortSignal) => Promise<void>;
export type BootstrapProcess = { pid: number; uid: number; realUid: number; startTime: string; executable: string };
export type BootstrapSafety = {
  home: string;
  uid: number;
  listProcesses(signal: AbortSignal): Promise<BootstrapProcess[]>;
  openOriginal(signal: AbortSignal): Promise<void>;
};
export type KeyBootstrapReadiness = { available: true; version: string; confirmation: string }
  | { available: false; issue: Issue };
export type WeChatRuntimeInstaller = (input: { runtimeDirectory: string; keyConfig: string; archive?: string; url?: string; signal: AbortSignal }) => Promise<void>;
export type WeChatProcessInspector = (signal: AbortSignal) => Promise<WeChatProcessRecord[]>;
export type BootstrapRequest = { operationId?: string; signal?: AbortSignal; onProgress?: (progress: WeChatBootstrapProgress) => void };

/** Fixed wxkey v1.4.8 CLI and environment, verified against the pinned source and runtime receipt. */
export function wxkeyBootstrapInvocation(command: string, keyConfig: string): WxkeyBootstrapInvocation {
  if (!isAbsolute(command) || !isAbsolute(keyConfig)) invalid('key_bootstrap_path_invalid', 'wxkey bootstrap 只能使用 provider 安装和管理的绝对路径。', 'bootstrap');
  return {
    command,
    args: ['bootstrap', '--config', keyConfig],
    keyConfig,
    env: {
      WXKEY_NO_ELEVATE: '1',
      WXKEY_KEEP_SHADOW_WECHAT: '0',
      WXKEY_NO_REOPEN_ORIGINAL_WECHAT: '0',
    },
  };
}

export interface WeChatSource {
  inspect(): Promise<Inspection>;
  prepare(input?: { keyConfig?: string }, signal?: AbortSignal): Promise<Inspection>;
  keyBootstrapReadiness(): KeyBootstrapReadiness;
  bootstrapKeys(request?: BootstrapRequest): Promise<void>;
  completeBootstrapVerification(verified: boolean): Promise<string | undefined>;
  call(tool: ReadTool, input: Record<string, unknown>, signal?: AbortSignal): Promise<ReadResult>;
  close(): Promise<void>;
}
export interface WeChatConfig {
  /** Distribution assets stay with this independent provider package. */
  assetsRoot?: string;
  runtimeConfig?: string;
  keyConfig?: string;
  /** Deployment-owned artifact location; private repository URLs never ship in source. */
  runtimeUrl?: string;
  /** Existing archive, checked against the release's fixed SHA-256 before use. */
  runtimeArchive?: string;
}

function missing(error: unknown): boolean { return (error as NodeJS.ErrnoException)?.code === 'ENOENT'; }
function invalid(code: string, message: string, phase = 'preflight'): never { throw new WeChatError(code, message, phase); }
const safeIdentifier = (value: unknown) => typeof value === 'string' && /^[\w.:-]{1,100}$/.test(value) ? value : undefined;

/** Reads only the explicitly addressed file; no discovery, preparation or credential writes. */
export async function readKeyConfiguration(keyConfig: string): Promise<string> {
  let keys: string;
  try {
    const stat = await lstat(keyConfig);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4 * 1024 * 1024) invalid('key_config_invalid', '微信密钥配置必须是有效的普通配置文件。');
    keys = await readFile(keyConfig, 'utf8');
  } catch (error) {
    if (missing(error)) invalid('key_preparation_required', '本机缺少有效 key_config；读取组件准备完成后仍需首次密钥准备。不得创建空文件。若已有合法配置，可调用 prepare({ keyConfig: "绝对路径" }) 复用。');
    throw error;
  }
  let account: Record<string, unknown>;
  try { account = JSON.parse(keys); } catch { invalid('key_config_invalid', '微信密钥配置不是有效的 JSON，尚未启动读取组件。'); }
  if (!account || typeof account.wxid !== 'string' || !account.wxid.trim() || typeof account.db_root !== 'string' || !isAbsolute(account.db_root)
    || !account.keys || typeof account.keys !== 'object' || Array.isArray(account.keys) || !Object.keys(account.keys).length
    || !Object.values(account.keys).every(value => typeof value === 'string' && value.length > 0)) {
    invalid('key_config_invalid', '微信密钥配置缺少真实账号、数据库目录或非空密钥。文件存在不代表已接入。');
  }
  return keys;
}

const PROCESS_STOP_TIMEOUT_MS = 1_500;

const BOOTSTRAP_SYSTEM_CODES = new Set<BootstrapSystemCode>(['EACCES', 'EPERM', 'ENOENT', 'ETIMEDOUT']);
const BOOTSTRAP_SIGNALS = new Set<BootstrapSignal>(['SIGABRT', 'SIGALRM', 'SIGBUS', 'SIGFPE', 'SIGHUP', 'SIGILL', 'SIGINT',
  'SIGKILL', 'SIGPIPE', 'SIGQUIT', 'SIGSEGV', 'SIGTERM', 'SIGTRAP', 'SIGUSR1', 'SIGUSR2']);
const BOOTSTRAP_STAGE_LABELS: Record<BootstrapFailureStage, string> = {
  prepare: '准备配置', pending_check: '检查准备状态', key_check: '检查密钥配置',
  process_snapshot: '核对微信进程', bootstrap: '固定首次准备', spawn: '启动子进程', stream_setup: '连接子进程管道',
  wait: '等待子进程', exit: '子进程退出', config_validation: '校验本地配置', executor: '执行器',
};
const BOOTSTRAP_FAILURE_LABELS: Record<BootstrapFailureType, string> = {
  permission_denied: '权限拒绝', not_found: '组件不存在', timeout: '超时', cancelled: '已取消', host_rejected: '宿主拒绝',
  nonzero_exit: '非零退出', signal_exit: '信号退出', config_missing: '未生成有效配置', config_invalid: '生成配置无效',
  preflight_failed: '准备前校验失败', bootstrap_failed: '固定准备执行失败', unknown: '未知错误类别',
};

function bootstrapErrorCode(error: unknown): BootstrapSystemCode | undefined {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === 'string' && BOOTSTRAP_SYSTEM_CODES.has(code as BootstrapSystemCode) ? code as BootstrapSystemCode : undefined;
}

function bootstrapFailureType(error: unknown): BootstrapFailureType {
  const runner = safeRuntimeDiagnostic(error);
  if (runner) return runner.failureType;
  const code = bootstrapErrorCode(error);
  const name = error instanceof Error ? error.name : '';
  if (code === 'EACCES' || code === 'EPERM') return 'permission_denied';
  if (code === 'ENOENT') return 'not_found';
  if (code === 'ETIMEDOUT' || name === 'TimeoutError') return 'timeout';
  if (name === 'AbortError') return 'cancelled';
  return 'unknown';
}

/** Only classify a host rejection at the host callback boundary itself. */
function hostBootstrapFailureType(error: unknown): BootstrapFailureType {
  if (error instanceof OperationRejectedError || (error instanceof Error && error.name === 'OperationRejectedError')) return 'host_rejected';
  return bootstrapFailureType(error);
}

const BOOTSTRAP_REASON_CODES = new Set<WeChatBootstrapReasonCode>([
  'runner_unavailable', 'request_invalid', 'provider_directory_changed', 'runtime_config_mismatch', 'runtime_receipt_invalid',
  'bootstrap_directory_changed', 'bootstrap_root_invalid', 'key_config_conflict',
  'wxkey_executable_invalid', 'wxkey_receipt_mismatch', 'shadow_path_mismatch', 'bootstrap_storage_invalid', 'permission_denied',
  'runtime_not_found', 'runner_timeout', 'host_rejected', 'spawn_failed', 'wait_failed', 'cancelled', 'nonzero_exit',
  'signal_exit', 'key_config_missing', 'key_config_invalid', 'prepare_failed', 'pending_check_failed', 'key_check_failed',
  'process_snapshot_failed', 'process_ownership_ambiguous', 'shadow_process_running', 'shadow_path_unsafe', 'bootstrap_failed',
  'key_config_exists', 'unknown',
]);
const BOOTSTRAP_FAILURE_TYPES = new Set<BootstrapFailureType>([
  'permission_denied', 'not_found', 'timeout', 'cancelled', 'host_rejected', 'nonzero_exit', 'signal_exit', 'config_missing', 'config_invalid',
  'preflight_failed', 'bootstrap_failed', 'unknown',
]);
const BOOTSTRAP_STAGES = new Set<BootstrapFailureStage>(['prepare', 'pending_check', 'key_check', 'process_snapshot', 'bootstrap',
  'spawn', 'stream_setup', 'wait', 'exit', 'config_validation', 'executor']);

/** Accept only the host runner's fixed, non-sensitive process facts. */
function safeRuntimeDiagnostic(error: unknown): BootstrapDiagnostic | undefined {
  if (!error || typeof error !== 'object') return;
  const raw = (error as { bootstrapDiagnostic?: unknown }).bootstrapDiagnostic;
  return safeBootstrapDiagnostic(raw);
}

function safeBootstrapDiagnostic(raw: unknown): BootstrapDiagnostic | undefined {
  if (!raw || typeof raw !== 'object') return;
  const value = raw as Record<string, unknown>;
  if (typeof value.stage !== 'string' || !BOOTSTRAP_STAGES.has(value.stage as BootstrapFailureStage)
    || !(typeof value.spawned === 'boolean' || value.spawned === 'unknown')
    || typeof value.failureType !== 'string' || !BOOTSTRAP_FAILURE_TYPES.has(value.failureType as BootstrapFailureType)) return;
  const diagnostic: BootstrapDiagnostic = {
    stage: value.stage as BootstrapFailureStage,
    spawned: value.spawned,
    failureType: value.failureType as BootstrapFailureType,
    reasonCode: typeof value.reasonCode === 'string' && BOOTSTRAP_REASON_CODES.has(value.reasonCode as WeChatBootstrapReasonCode)
      ? value.reasonCode as WeChatBootstrapReasonCode : 'unknown',
  };
  if (typeof value.operationId === 'string' && /^[0-9a-f-]{36}$/i.test(value.operationId)) diagnostic.operationId = value.operationId;
  if (typeof value.systemCode === 'string' && BOOTSTRAP_SYSTEM_CODES.has(value.systemCode as BootstrapSystemCode)) diagnostic.systemCode = value.systemCode as BootstrapSystemCode;
  if (Number.isSafeInteger(value.exitCode) && (value.exitCode as number) >= 0 && (value.exitCode as number) <= 255) diagnostic.exitCode = value.exitCode as number;
  if (typeof value.signal === 'string' && BOOTSTRAP_SIGNALS.has(value.signal as BootstrapSignal)) diagnostic.signal = value.signal as BootstrapSignal;
  return diagnostic;
}

function defaultBootstrapReason(stage: BootstrapFailureStage, failureType: BootstrapFailureType): WeChatBootstrapReasonCode {
  if (failureType === 'permission_denied') return 'permission_denied';
  if (failureType === 'not_found') return 'runtime_not_found';
  if (failureType === 'timeout') return 'runner_timeout';
  if (failureType === 'cancelled') return 'cancelled';
  if (failureType === 'host_rejected') return 'host_rejected';
  if (failureType === 'nonzero_exit') return 'nonzero_exit';
  if (failureType === 'signal_exit') return 'signal_exit';
  if (failureType === 'config_missing') return 'key_config_missing';
  if (failureType === 'config_invalid') return 'key_config_invalid';
  return stage === 'wait' ? 'wait_failed' : 'unknown';
}

function bootstrapFailureMessage(diagnostic: BootstrapDiagnostic): string {
  const spawned = diagnostic.spawned === 'unknown' ? '启动状态未知' : diagnostic.spawned ? '已启动' : '未启动';
  const status = diagnostic.exitCode !== undefined ? `；退出码 ${diagnostic.exitCode}` : diagnostic.signal ? `；信号 ${diagnostic.signal}` : '';
  const system = diagnostic.systemCode ? `；系统码 ${diagnostic.systemCode}` : '';
  return `wxkey bootstrap 未完成（阶段：${BOOTSTRAP_STAGE_LABELS[diagnostic.stage]}；进程${spawned}；${BOOTSTRAP_FAILURE_LABELS[diagnostic.failureType]}${status}${system}）。输出已隐藏。`;
}

function bootstrapFailure(diagnostic: BootstrapDiagnostic): WeChatError {
  const safe = { ...diagnostic, reasonCode: diagnostic.reasonCode ?? defaultBootstrapReason(diagnostic.stage, diagnostic.failureType) };
  return new WeChatError('wxkey_bootstrap_failed', bootstrapFailureMessage(safe), 'bootstrap', safe);
}

const BOUNDARY_REASON_BY_ERROR: Record<string, WeChatBootstrapReasonCode> = {
  key_bootstrap_process_ambiguous: 'process_ownership_ambiguous',
  key_bootstrap_shadow_running: 'shadow_process_running',
  key_bootstrap_shadow_unsafe: 'shadow_path_unsafe',
  key_bootstrap_marker_invalid: 'pending_check_failed',
  key_preparation_required: 'key_config_missing',
  key_config_invalid: 'key_config_invalid',
  key_config_exists: 'key_config_exists',
};

function bootstrapBoundaryDiagnostic(error: unknown, stage: BootstrapFailureStage, reasonCode: WeChatBootstrapReasonCode,
  operationId?: string, spawned: boolean | 'unknown' = false): BootstrapDiagnostic {
  const prior = error instanceof WeChatError ? safeBootstrapDiagnostic(error.diagnostic) : safeRuntimeDiagnostic(error);
  if (prior) return { ...prior, ...(prior.operationId ? {} : operationId ? { operationId } : {}) };

  const wechatCode = error instanceof WeChatError ? error.wechatCode : undefined;
  const mappedReason = wechatCode ? BOUNDARY_REASON_BY_ERROR[wechatCode] : undefined;
  const systemCode = bootstrapErrorCode(error);
  // WeChatError inherits OperationRejectedError for Workbench semantics; that
  // does not mean the host rejected the operation.
  let failureType = error instanceof WeChatError ? bootstrapFailureType(error) : hostBootstrapFailureType(error);
  if (wechatCode === 'key_preparation_required') failureType = 'config_missing';
  else if (wechatCode === 'key_config_invalid' || wechatCode === 'key_config_exists' || wechatCode === 'key_bootstrap_marker_invalid') failureType = 'config_invalid';
  else if (failureType === 'unknown') failureType = stage === 'bootstrap' ? 'bootstrap_failed' : 'preflight_failed';
  return {
    stage, spawned, failureType,
    reasonCode: mappedReason ?? (systemCode === 'EACCES' || systemCode === 'EPERM' ? 'permission_denied'
      : systemCode === 'ENOENT' ? 'runtime_not_found' : systemCode === 'ETIMEDOUT' ? 'runner_timeout' : reasonCode),
    ...(operationId ? { operationId } : {}),
    ...(systemCode ? { systemCode } : {}),
  };
}

/** Sanitize failures at an initialize boundary without replacing a more specific runner diagnostic. */
export function bootstrapBoundaryFailure(error: unknown, stage: BootstrapFailureStage, operationId?: string,
  reasonCode?: WeChatBootstrapReasonCode): WeChatError {
  const fallback = reasonCode ?? (stage === 'prepare' ? 'prepare_failed' : stage === 'pending_check' ? 'pending_check_failed'
    : stage === 'key_check' ? 'key_check_failed' : stage === 'process_snapshot' ? 'process_snapshot_failed' : 'bootstrap_failed');
  const diagnostic = bootstrapBoundaryDiagnostic(error, stage, fallback, operationId);
  const safeCodes = new Set(['wxkey_host_capability_unavailable', 'runtime_incomplete', 'key_bootstrap_process_ambiguous',
    'key_bootstrap_shadow_running', 'key_bootstrap_shadow_unsafe', 'key_bootstrap_marker_invalid', 'key_preparation_required',
    'key_config_invalid', 'key_config_exists']);
  if (error instanceof WeChatError && safeCodes.has(error.wechatCode)) {
    return new WeChatError(error.wechatCode, bootstrapFailureMessage(diagnostic), 'bootstrap', diagnostic);
  }
  return bootstrapFailure(diagnostic);
}

function waitForExit(child: ManagedProcess): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Managed process exit was not confirmed')), PROCESS_STOP_TIMEOUT_MS);
    void Promise.resolve().then(() => child.wait()).then(() => { clearTimeout(timer); resolve(); }, error => { clearTimeout(timer); reject(error); });
  });
}

/** Signals only the exact managed handle returned by Worka's subprocess host. */
async function stopManaged(child: ManagedProcess): Promise<void> {
  for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
    // A rejected signal request is not evidence of exit. Always confirm with wait().
    try { void Promise.resolve(child.kill(signal)).catch(() => {}); } catch { /* Still try to confirm exit, then escalate. */ }
    try { await waitForExit(child); return; } catch { /* Escalate once, then report unconfirmed cleanup. */ }
  }
  throw new WeChatError('process_cleanup_failed', '无法确认 Worka 创建的微信读取子进程已退出；关闭未完成。只尝试回收了宿主返回的子进程句柄，未操作微信登录进程。', 'lifecycle');
}

/**
 * Run the fixed bootstrap through the Worka host process boundary. Output is
 * drained and discarded because wxkey diagnostics may contain local key data.
 */
async function runWxkeyBootstrap(runtime: RuntimeHost, invocation: WxkeyBootstrapInvocation, signal: AbortSignal,
  retire: (child: ManagedProcess) => Promise<void>, hostSpawn?: () => Promise<ManagedProcess>,
  onProgress?: (stage: WeChatBootstrapProgress['stage']) => void): Promise<void> {
  signal.throwIfAborted();
  let child: ManagedProcess;
  try {
    child = hostSpawn ? await hostSpawn()
      : await runtime.subprocess.spawn({ command: invocation.command, args: invocation.args, env: invocation.env });
    onProgress?.('spawned');
  }
  catch (error) {
    if (signal.aborted) throw new WeChatError('key_bootstrap_cancelled', '首次密钥准备已取消；wxkey 尚未启动，输出已隐藏。', 'bootstrap', {
      stage: 'spawn', spawned: false, failureType: 'cancelled', reasonCode: 'cancelled',
    });
    const runner = safeRuntimeDiagnostic(error);
    const failureType = runner?.failureType ?? hostBootstrapFailureType(error);
    throw bootstrapFailure({ ...(runner ?? {}), stage: runner?.stage ?? 'spawn', spawned: runner?.spawned ?? false, failureType,
      reasonCode: runner?.reasonCode ?? defaultBootstrapReason('spawn', failureType),
      ...(runner?.operationId ? { operationId: runner.operationId } : {}),
      ...(runner?.systemCode ? { systemCode: runner.systemCode } : bootstrapErrorCode(error) ? { systemCode: bootstrapErrorCode(error)! } : {}) });
  }
  const stops: (() => void)[] = [];
  const discard = (_chunk: string | Uint8Array) => {};
  const drain = (stream: ManagedProcess['stdout'] | undefined) => {
    if (!stream) return;
    if (stream.onData) stops.push(stream.onData(discard));
    else if (stream.on) {
      stream.on('data', discard);
      stops.push(() => {
        if (stream.off) stream.off('data', discard);
        else stream.removeListener?.('data', discard);
      });
    }
  };
  let cancel!: (reason: unknown) => void;
  const cancelled = new Promise<never>((_resolve, reject) => { cancel = reject; });
  const abort = () => cancel(signal.reason);
  let exited = false;
  let stage: BootstrapFailureStage = 'stream_setup';
  try {
    drain(child.stdout);
    drain(child.stderr);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    stage = 'wait';
    let result: Awaited<ReturnType<ManagedProcess['wait']>>;
    try { result = await Promise.race([Promise.resolve().then(() => child.wait()), cancelled]); }
    catch (error) {
      if (signal.aborted) throw error;
      const runner = safeRuntimeDiagnostic(error);
      if (runner) {
        // Config validation runs only after the host has confirmed child exit.
        // Retiring that already-exited handle would turn its validation failure
        // into a misleading process-cleanup failure.
        if (runner.stage === 'config_validation' || runner.stage === 'exit') exited = true;
        throw bootstrapFailure(runner);
      }
      throw bootstrapFailure({ stage: 'wait', spawned: true, failureType: bootstrapFailureType(error),
        ...(bootstrapErrorCode(error) ? { systemCode: bootstrapErrorCode(error)! } : {}) });
    }
    exited = true;
    signal.throwIfAborted();
    onProgress?.('exited');
    if (result.code !== 0 || result.signal) {
      const signalName = typeof result.signal === 'string' && BOOTSTRAP_SIGNALS.has(result.signal as BootstrapSignal) ? result.signal as BootstrapSignal : undefined;
      const exitCode = Number.isInteger(result.code) && result.code! >= 0 && result.code! <= 255 ? result.code! : undefined;
      throw bootstrapFailure({ stage: 'exit', spawned: true, failureType: signalName ? 'signal_exit' : exitCode !== undefined ? 'nonzero_exit' : 'unknown',
        ...(exitCode !== undefined ? { exitCode } : {}), ...(signalName ? { signal: signalName } : {}) });
    }
  } catch (error) {
    if (error instanceof WeChatError && error.diagnostic) throw error;
    if (signal.aborted) throw new WeChatError('key_bootstrap_cancelled', '首次密钥准备已取消；输出已隐藏，配置将保留为可恢复状态。', 'bootstrap', {
      stage, spawned: true, failureType: 'cancelled',
    });
    const runner = safeRuntimeDiagnostic(error);
    if (runner) throw bootstrapFailure(runner);
    throw bootstrapFailure({ stage, spawned: true, failureType: bootstrapFailureType(error),
      ...(bootstrapErrorCode(error) ? { systemCode: bootstrapErrorCode(error)! } : {}) });
  } finally {
    signal.removeEventListener('abort', abort);
    for (const stop of stops) stop();
    if (!exited) await retire(child);
  }
}

const ORIGINAL_WECHAT_APP = '/Applications/WeChat.app';

function withinApp(candidate: string, app: string): boolean {
  if (!isAbsolute(candidate)) return false;
  const rel = relative(app, candidate);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

async function capturedCommand(runtime: RuntimeHost, command: string, args: string[], signal: AbortSignal,
  retire: (child: ManagedProcess) => Promise<void>, allowedCodes: number[] = [0], env: Record<string, string> = {}): Promise<string> {
  signal.throwIfAborted();
  const child = await runtime.subprocess.spawn({ command, args, env });
  let output = '';
  const stops: (() => void)[] = [];
  const attach = (stream: ManagedProcess['stdout'] | undefined) => {
    if (!stream) return;
    const decoder = new StringDecoder('utf8');
    const listener = (chunk: string | Uint8Array) => {
      output = (output + (typeof chunk === 'string' ? chunk : decoder.write(Buffer.from(chunk)))).slice(-64 * 1024);
    };
    if (stream.onData) stops.push(stream.onData(listener));
    else {
      stream.on?.('data', listener);
      stops.push(() => { if (stream.off) stream.off('data', listener); else stream.removeListener?.('data', listener); });
    }
  };
  attach(child.stdout);
  const deadline = AbortSignal.timeout(5_000);
  const combined = AbortSignal.any([signal, deadline]);
  let exited = false;
  let cancelWait!: () => void;
  const waitCancelled = new Promise<never>((_resolve, reject) => {
    cancelWait = () => reject(combined.reason);
    if (combined.aborted) cancelWait();
    else combined.addEventListener('abort', cancelWait, { once: true });
  });
  try {
    const exit = await Promise.race([child.wait(), waitCancelled]);
    exited = true;
    signal.throwIfAborted();
    if (deadline.aborted) throw new Error('Timed out while checking WeChat process ownership');
    const code = exit.code;
    if (code === null || code === undefined || !allowedCodes.includes(code)) throw new Error(`Process check failed (${code ?? exit.signal ?? 'unknown'})`);
    return output;
  } finally {
    combined.removeEventListener('abort', cancelWait);
    for (const stop of stops) stop();
    if (!exited) await retire(child);
  }
}

function defaultBootstrapSafety(runtime: RuntimeHost, retire: (child: ManagedProcess) => Promise<void>, inspectProcesses?: WeChatProcessInspector): BootstrapSafety {
  const uid = typeof process.getuid === 'function' ? process.getuid() : -1;
  return {
    home: homedir(),
    uid,
    async listProcesses(signal) {
      if (inspectProcesses) return inspectProcesses(signal);
      if (uid < 0) throw new Error('Cannot determine current user for safe WeChat process checks');
      const pidOutput = await capturedCommand(runtime, '/usr/bin/pgrep', ['-x', 'WeChat'], signal, retire, [0, 1]);
      const pids = pidOutput.split(/\s+/).filter(Boolean).map(Number);
      if (pids.some(pid => !Number.isSafeInteger(pid) || pid <= 0)) throw new Error('WeChat process list was ambiguous');
      const result: BootstrapProcess[] = [];
      for (const pid of pids) {
        const row = await capturedCommand(runtime, '/bin/ps', ['-p', String(pid), '-o', 'uid=', '-o', 'ruid=', '-o', 'lstart=', '-o', 'comm='], signal, retire, [0], { LC_ALL: 'C' });
        const match = row.trim().match(/^(\d+)\s+(\d+)\s+(.{24})\s+(.+)$/);
        if (!match || !/^\d+$/.test(match[1]!) || !/^\d+$/.test(match[2]!)
          || !match[3]!.trim() || !isAbsolute(match[4]!.trim())) {
          throw new Error('WeChat process ownership could not be verified');
        }
        result.push({ pid, uid: Number(match[1]), realUid: Number(match[2]), startTime: match[3]!.trim(), executable: match[4]!.trim() });
      }
      return result;
    },
    async openOriginal(signal) {
      await capturedCommand(runtime, '/usr/bin/open', [ORIGINAL_WECHAT_APP], signal, retire);
    },
  };
}

function assertSafeWeChatProcesses(processes: BootstrapProcess[], safety: BootstrapSafety, shadowPath: string): boolean {
  if (processes.some(process => !Number.isSafeInteger(process.pid) || process.pid <= 0 || !Number.isSafeInteger(process.uid)
    || !Number.isSafeInteger(process.realUid) || typeof process.startTime !== 'string' || !process.startTime.trim() || !isAbsolute(process.executable))) {
    invalid('key_bootstrap_process_ambiguous', 'WeChat 进程记录不完整或无法确认；为避免误操作，未启动首次准备。', 'bootstrap');
  }
  if (processes.some(process => process.uid !== safety.uid && process.realUid !== safety.uid && withinApp(process.executable, shadowPath))) {
    invalid('key_bootstrap_shadow_running', '固定影子微信仍在运行；为避免中断其会话，未启动首次准备。请先由用户处理该副本后重试。', 'bootstrap');
  }
  const owned = processes.filter(process => process.uid === safety.uid && process.realUid === safety.uid);
  if (processes.some(process => (process.uid === safety.uid || process.realUid === safety.uid) && process.uid !== process.realUid)
    || owned.length > 1 || owned.some(process => !withinApp(process.executable, ORIGINAL_WECHAT_APP))) {
    invalid('key_bootstrap_process_ambiguous', '检测到当前用户有多个、所有权不一致或路径无法确认的 WeChat 进程；为避免误操作，未启动首次准备。', 'bootstrap');
  }
  return owned.length === 1;
}

function sameProcessSnapshot(left: BootstrapProcess[], right: BootstrapProcess[]): boolean {
  if (left.length !== right.length) return false;
  const identity = (process: BootstrapProcess) => `${process.pid}\0${process.uid}\0${process.realUid}\0${process.startTime}\0${process.executable}`;
  const before = left.map(identity).sort();
  const after = right.map(identity).sort();
  return before.every((entry, index) => entry === after[index]);
}

async function pathIsPresent(path: string): Promise<boolean> {
  try { await lstat(path); return true; }
  catch (error) { if (missing(error)) return false; throw error; }
}

async function preserveUnverifiedKeyConfig(path: string): Promise<string | undefined> {
  let stat;
  try { stat = await lstat(path); }
  catch (error) { if (missing(error)) return undefined; throw error; }
  if (!stat.isFile() || stat.isSymbolicLink()) throw new WeChatError('key_config_unverified', `首次准备留下的配置不是普通文件；未修改路径 ${path}。`, 'bootstrap');
  const preserved = `${path}.unverified-${randomUUID()}`;
  await rename(path, preserved);
  return preserved;
}

async function preserveShadowApp(shadowPath: string): Promise<string | undefined> {
  let stat;
  try { stat = await lstat(shadowPath); }
  catch (error) { if (missing(error)) return undefined; throw error; }
  if (!stat.isDirectory() || stat.isSymbolicLink()) invalid('key_bootstrap_shadow_unsafe', '固定影子微信路径不是可信目录；未启动首次准备。', 'bootstrap');
  const backupPath = join(dirname(shadowPath), `${basename(shadowPath, '.app')}.preserved-${randomUUID()}.app`);
  await rename(shadowPath, backupPath);
  return backupPath;
}

async function runWithBootstrapSafety(runtime: RuntimeHost, invocation: WxkeyBootstrapInvocation, signal: AbortSignal,
  retire: (child: ManagedProcess) => Promise<void>, safety: BootstrapSafety, operationId: string,
  run: (guarded: WxkeyBootstrapInvocation) => Promise<void>): Promise<void> {
  const shadowPath = join(safety.home, 'Library/Application Support/wx-mcp/WeChat-shadow.app');
  const snapshot = async (): Promise<BootstrapProcess[]> => {
    try {
      const processes = await safety.listProcesses(signal);
      assertSafeWeChatProcesses(processes, safety, shadowPath);
      return processes;
    } catch (error) {
      signal.throwIfAborted();
      throw bootstrapBoundaryFailure(error, 'process_snapshot', operationId, 'process_snapshot_failed');
    }
  };
  const before = await snapshot();
  const originalWasRunning = before.some(process => process.uid === safety.uid && process.realUid === safety.uid
    && withinApp(process.executable, ORIGINAL_WECHAT_APP));
  const beforeMutation = await snapshot();
  if (!sameProcessSnapshot(before, beforeMutation)) {
    throw bootstrapBoundaryFailure(new WeChatError('key_bootstrap_process_ambiguous', 'WeChat process snapshot changed.', 'bootstrap'),
      'process_snapshot', operationId, 'process_ownership_ambiguous');
  }
  let priorShadow: string | undefined;
  try { priorShadow = await preserveShadowApp(shadowPath); }
  catch { throw bootstrapBoundaryFailure(new WeChatError('key_bootstrap_shadow_unsafe', 'Existing shadow path is unsafe.', 'bootstrap'),
    'bootstrap', operationId, 'shadow_path_unsafe'); }
  const guarded = { ...invocation, env: { ...invocation.env, WXKEY_SHADOW_WECHAT_APP: shadowPath } };
  try {
    await run(guarded);
    return;
  } catch (runError) {
    const recovery: string[] = [];
    const recoverySignal = new AbortController().signal;
    let recoveryStateUncertain = false;
    try {
      const after = await safety.listProcesses(recoverySignal);
      const invalidSnapshot = after.some(process => !Number.isSafeInteger(process.pid) || process.pid <= 0 || !Number.isSafeInteger(process.uid)
        || !Number.isSafeInteger(process.realUid) || typeof process.startTime !== 'string' || !process.startTime.trim() || !isAbsolute(process.executable));
      const runningShadow = after.some(process => process.uid === safety.uid && process.realUid === safety.uid && withinApp(process.executable, shadowPath));
      const shadowProcesses = after.filter(process => withinApp(process.executable, shadowPath));
      const foreignShadow = shadowProcesses.some(process => process.uid !== safety.uid && process.realUid !== safety.uid);
      const uncertainShadow = shadowProcesses.some(process => (process.uid === safety.uid) !== (process.realUid === safety.uid));
      const unsafeOwned = after.filter(process => process.uid === safety.uid || process.realUid === safety.uid)
        .filter(process => process.uid !== safety.uid || process.realUid !== safety.uid
          || (!withinApp(process.executable, shadowPath) && !withinApp(process.executable, ORIGINAL_WECHAT_APP)));
      recoveryStateUncertain = runningShadow || foreignShadow || uncertainShadow || invalidSnapshot;
      if (unsafeOwned.length || invalidSnapshot) recovery.push('当前 WeChat 进程归属、启动时间或路径不明确；未终止任何进程，请人工确认微信运行状态');
      if (foreignShadow) recovery.push(`其他 UID 正在使用当前用户的影子路径 ${shadowPath}；未改动该目录或进程`);
      if (priorShadow) {
        let recoverySnapshotStable = true;
        if (!runningShadow && !foreignShadow && !uncertainShadow && !invalidSnapshot) {
          const beforeRecoveryMove = await safety.listProcesses(recoverySignal);
          recoverySnapshotStable = !beforeRecoveryMove.some(process => !Number.isSafeInteger(process.pid) || process.pid <= 0 || !Number.isSafeInteger(process.uid)
            || !Number.isSafeInteger(process.realUid) || typeof process.startTime !== 'string' || !process.startTime.trim() || !isAbsolute(process.executable))
            && sameProcessSnapshot(after, beforeRecoveryMove);
        }
        if (runningShadow || foreignShadow || uncertainShadow || invalidSnapshot || !recoverySnapshotStable) {
          if (!recoverySnapshotStable) {
            recoveryStateUncertain = true;
            recovery.push(`WeChat 进程身份快照在恢复前发生变化；影子目录未移动，请人工检查 ${shadowPath}`);
          }
          if (runningShadow || foreignShadow || uncertainShadow) {
            recovery.push(`影子微信仍在运行或归属不明于 ${shadowPath}，未终止任何进程；原影子副本已保留在 ${priorShadow}`);
          } else if (invalidSnapshot) {
            recovery.push(`WeChat 进程快照信息不完整；影子目录未移动，原影子副本已保留在 ${priorShadow}`);
          } else {
            recovery.push(`影子目录未移动；原影子副本已保留在 ${priorShadow}`);
          }
        } else {
          if (await pathIsPresent(shadowPath)) {
            const failedShadow = join(dirname(shadowPath), `${basename(shadowPath, '.app')}.failed-${randomUUID()}.app`);
            await rename(shadowPath, failedShadow);
            recovery.push(`失败时生成的影子副本保留在 ${failedShadow}`);
          }
          await rename(priorShadow, shadowPath);
          recovery.push(`原影子副本已恢复到 ${shadowPath}`);
        }
      } else if (runningShadow) {
        recovery.push(`影子微信仍在运行，未终止任何进程；处理副本前请人工确认 ${shadowPath}`);
      }

      if (originalWasRunning) {
        const originalStillRunning = after.some(process => process.uid === safety.uid && withinApp(process.executable, ORIGINAL_WECHAT_APP));
        const ownedProcesses = after.filter(process => process.uid === safety.uid || process.realUid === safety.uid);
        if (recoveryStateUncertain) {
          recovery.push('进程状态在恢复检查中发生变化；未重新打开原版微信，请人工确认后处理');
        } else if (!originalStillRunning && ownedProcesses.length === 0) {
          await safety.openOriginal(recoverySignal);
          recovery.push('已重新打开执行前正在运行的原版微信');
        } else if (!originalStillRunning) {
          recovery.push('检测到其他或归属不明的 WeChat 进程，未启动原版以避免干扰；请人工确认微信运行状态');
        }
      }
    } catch {
      if (priorShadow) recovery.push(`自动恢复无法确认；原影子副本仍保留在 ${priorShadow}`);
      if (originalWasRunning) recovery.push('未能确认原版微信是否已恢复；请人工检查并按需打开 /Applications/WeChat.app');
    }
    if (recovery.length) {
      const diagnostic = runError instanceof WeChatError ? safeBootstrapDiagnostic(runError.diagnostic) : undefined;
      throw new WeChatError('wxkey_bootstrap_recovery_required', `首次准备失败；wxkey 诊断输出已隐藏。${recovery.join('；')}`, 'bootstrap', diagnostic);
    }
    throw runError;
  }
}

export class LocalWeChatSource implements WeChatSource {
  private readonly assetsRoot: string;
  private readonly profileConfig: string;
  private readonly stop = new AbortController();
  private child?: ManagedProcess;
  private starting?: Promise<void>;
  private readonly starts = new Set<Promise<void>>();
  private closing?: Promise<void>;
  private readonly preparations = new Set<Promise<Inspection>>();
  private readonly bootstraps = new Set<Promise<void>>();
  private readonly bootstrapSafety: BootstrapSafety;
  private pendingBootstrapConfig?: { path: string; marker: string };
  private finishingBootstrap?: Promise<string | undefined>;
  private readonly retirements = new Set<Promise<void>>();
  private readonly retired = new WeakMap<ManagedProcess, Promise<void>>();
  private readerGeneration = 0;
  private activeFingerprint?: string;
  private nextId = 0;
  private buffer = '';
  private readonly listeners: (() => void)[] = [];
  private pending = new Map<number, { resolve(value: ReadResult): void; reject(error: unknown): void }>();
  private ready?: { resolve(): void; reject(error: unknown): void };

  constructor(private readonly runtime: RuntimeHost, private readonly dataRoot: string, private readonly config: WeChatConfig = {},
    private readonly environment: { platform: NodeJS.Platform; arch: string } = process,
    private readonly wxkeyBootstrapExecutor?: WxkeyBootstrapExecutor, bootstrapSafety?: BootstrapSafety,
    private readonly runtimeInstaller?: WeChatRuntimeInstaller, processInspector?: WeChatProcessInspector,
    private readonly hostBootstrapHome?: string, private readonly hostBootstrap?: WeChatBootstrapSpawner,
    private readonly requireHostBootstrap = false) {
    this.assetsRoot = config.assetsRoot ?? dirname(fileURLToPath(import.meta.url));
    this.profileConfig = resolve(join(dataRoot, 'providers/worka-wechat/runtime.json'));
    this.bootstrapSafety = bootstrapSafety ?? defaultBootstrapSafety(runtime, child => this.retireProcess(child), processInspector);
  }

  private async configPath(): Promise<string> {
    try { await access(this.profileConfig); return this.profileConfig; }
    catch (error) { if (!missing(error)) throw error; }
    return resolve(this.config.runtimeConfig ?? process.env.WORKA_WECHAT_RUNTIME_CONFIG ?? this.profileConfig);
  }

  private async readConfiguration(file: string): Promise<{ config: RuntimeConfig; text: string }> {
    const stat = await lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink()) invalid('runtime_config_invalid', '微信运行配置必须是普通 JSON 文件。');
    const text = await readFile(file, 'utf8');
    let config: RuntimeConfig;
    try { config = JSON.parse(text); } catch { invalid('runtime_config_invalid', '微信运行配置不是有效的 JSON，尚未启动读取组件。'); }
    for (const key of ['python', 'project', 'cli', 'wcdb', 'metadata_state', 'key_config'] as const) {
      if (typeof config?.[key] !== 'string' || !isAbsolute(config[key])) invalid('runtime_config_invalid', `微信运行配置缺少绝对路径 ${key}。`);
    }
    return { config, text };
  }

  private bootstrapMarker(keyConfig: string): string {
    const identity = createHash('sha256').update(resolve(keyConfig)).digest('hex');
    return join(dirname(this.profileConfig), `key-bootstrap-${identity}.pending`);
  }

  private async hasPendingBootstrap(keyConfig: string): Promise<boolean> {
    const marker = this.bootstrapMarker(keyConfig);
    let stat;
    try { stat = await lstat(marker); }
    catch (error) { if (missing(error)) return false; throw error; }
    if (!stat.isFile() || stat.isSymbolicLink()) invalid('key_bootstrap_marker_invalid', '首次准备状态标记不是可信普通文件；未继续读取或覆盖配置。', 'bootstrap');
    this.pendingBootstrapConfig = { path: keyConfig, marker };
    return true;
  }

  private async markBootstrapPending(keyConfig: string): Promise<void> {
    const marker = this.bootstrapMarker(keyConfig);
    await mkdir(dirname(marker), { recursive: true, mode: 0o700 });
    if (await pathIsPresent(marker)) {
      const stat = await lstat(marker);
      if (!stat.isFile() || stat.isSymbolicLink()) invalid('key_bootstrap_marker_invalid', '首次准备状态标记不是可信普通文件；未启动 wxkey。', 'bootstrap');
    }
    const temporary = `${marker}.${randomUUID()}.next`;
    try {
      await writeFile(temporary, 'pending\n', { mode: 0o600, flag: 'wx' });
      await rename(temporary, marker);
      this.pendingBootstrapConfig = { path: keyConfig, marker };
    } finally { await rm(temporary, { force: true }); }
  }

  private async clearBootstrapPending(keyConfig: string): Promise<void> {
    const marker = this.bootstrapMarker(keyConfig);
    await rm(marker, { force: true });
    if (this.pendingBootstrapConfig?.marker === marker) this.pendingBootstrapConfig = undefined;
  }

  async inspect(): Promise<Inspection> {
    const configFile = await this.configPath();
    let keyConfig = this.config.keyConfig ?? process.env.WORKA_WECHAT_KEY_CONFIG ?? join(this.dataRoot, 'providers/worka-wechat/key_config.json');
    let runtimeInstalled = false;
    try {
      if (this.environment.platform !== 'darwin' || this.environment.arch !== 'arm64') invalid('platform_unsupported', '本机微信读取组件目前仅支持 macOS arm64。');
      let loaded: Awaited<ReturnType<LocalWeChatSource['readConfiguration']>>;
      try { loaded = await this.readConfiguration(configFile); }
      catch (error) { if (missing(error)) invalid('runtime_missing', '尚未安装微信读取组件；可以调用 prepare 完成固定版本组件安装。'); throw error; }
      keyConfig = loaded.config.key_config;
      try {
        await access(loaded.config.python, constants.X_OK);
        await access(loaded.config.cli, constants.X_OK);
        await access(join(dirname(loaded.config.cli), 'wxkey'), constants.X_OK);
        await access(loaded.config.wcdb, constants.R_OK);
        await access(join(loaded.config.project, 'src/wechat_cli_mcp/server.py'), constants.R_OK);
      } catch (error) {
        if (missing(error)) invalid('runtime_incomplete', '微信运行配置引用的组件不完整；调用 prepare 安装发行版组件。');
        throw error;
      }
      const pinnedRelease = JSON.parse(await readFile(join(this.assetsRoot, 'runtime/release.json'), 'utf8'));
      const installedReceipt = JSON.parse(await readFile(join(dirname(loaded.config.project), 'receipt.json'), 'utf8'));
      if (pinnedRelease?.platform !== 'darwin' || pinnedRelease?.arch !== 'arm64' || !/^\d+\.\d+\.\d+$/.test(pinnedRelease?.version ?? '')
        || installedReceipt?.schemaVersion !== 1 || installedReceipt?.platform !== 'darwin' || installedReceipt?.arch !== 'arm64'
        || !/^\d+\.\d+\.\d+$/.test(installedReceipt?.version ?? '')) {
        invalid('runtime_receipt_invalid', '微信运行组件缺少有效的发行版本收据；调用 prepare 安装固定发行版组件。', 'install');
      }
      if (installedReceipt.version !== pinnedRelease.version) {
        invalid('runtime_outdated', `已安装微信读取组件 ${installedReceipt.version}；prepare 将升级到 provider 固定版本 ${pinnedRelease.version}。`, 'install');
      }
      runtimeInstalled = true;
      const bootstrapVerificationPending = await this.hasPendingBootstrap(keyConfig);
      try {
        const keys = await readKeyConfiguration(keyConfig);
        return { configFile, runtimeInstalled, keyConfig, fingerprint: createHash('sha256').update(loaded.text).update(keys).digest('hex'),
          ...(bootstrapVerificationPending ? { bootstrapVerificationPending: true } : {}) };
      } catch (error) {
        if (bootstrapVerificationPending && error instanceof WeChatError && error.wechatCode === 'key_config_invalid') {
          return { configFile, runtimeInstalled, keyConfig, bootstrapVerificationPending: true,
            issue: { code: 'key_preparation_required', message: '上次首次准备留下了未经验证的配置；该文件会先保留，再允许重试。', phase: 'bootstrap' } };
        }
        throw error;
      }
    } catch (error) {
      return { configFile, runtimeInstalled, keyConfig, issue: issue(error) };
    }
  }

  keyBootstrapReadiness(): KeyBootstrapReadiness {
    if (this.requireHostBootstrap && (!this.hostBootstrap || !this.hostBootstrapHome)) return {
      available: false,
      issue: { code: 'wxkey_host_capability_unavailable', phase: 'bootstrap', message: '当前 Worka 宿主未提供受限的首次准备执行器；未启动 wxkey。请升级 Worka 后重试。' },
    };
    return {
      available: true,
      version: 'wxkey v1.4.8',
      confirmation: [
        '这会在本机持久写入微信数据库密钥到当前 provider 配置路径，文件权限为 0600；provider 会隐藏 wxkey 输出。本次私人微信副本允许同一用户调试，组件只申请只读访问，不请求管理员认证；SIP 与其他系统安全设置不变。',
        '执行前 provider 与固定 wxkey 都按发起账户 UID 和已核验的应用路径检查进程。其他账户使用共享 /Applications/WeChat.app 不会被关闭；当前账户有多个实例、归属或路径不明，或当前账户的影子副本正在运行时，首次准备会停止。不要在准备期间另行启动当前账户的微信。',
        '对于官方 Hardened Runtime 签名的微信，固定流程会结束唯一已确认的原版进程，把 /Applications/WeChat.app 复制到 Worka 为本次操作创建的独立 WeChat-shadow.app 目录，只对副本做 ad-hoc 签名并启动它。审批弹窗会展示本次确切目录。若该目录已有内容，provider 会先保存在同目录的唯一 .preserved-*.app 路径，不覆盖旧副本。你可能需要在副本中重新登录并用手机确认。',
        '正常成功时 wxkey 会关闭本次影子副本；若失败，provider 仅在 UID、应用路径和进程启动时间均可确认时结束本次影子副本，并恢复原影子目录和执行前正在运行的当前账户原版微信。状态不明时不发信号，保留副本并给出人工恢复路径。',
        '固定 wxkey 不提供重签共享原版微信的分支；签名操作只针对当前账户的影子副本，不改变 /Applications/WeChat.app 或系统安全设置。',
        '实际 status 与最多一条消息的 timeline 读取通过后才认定初始化完成；若失败，新生成但未经验证的 key_config 会保留为 .unverified-* 文件并移出活动路径，以便重试。',
      ].join('\n'),
    };
  }

  bootstrapKeys(request: BootstrapRequest = {}): Promise<void> {
    const operationId = request.operationId ?? randomUUID();
    const signal = request.signal ? AbortSignal.any([this.stop.signal, request.signal]) : this.stop.signal;
    const progress = (value: WeChatBootstrapProgress['stage'] | WeChatBootstrapProgress) => {
      try { request.onProgress?.(typeof value === 'string' ? { operationId, stage: value } : value); } catch { /* Observability must not interrupt bootstrap. */ }
    };
    progress({ operationId, stage: 'accepted' });
    const task = this.runBootstrapKeys(signal, operationId, progress);
    this.bootstraps.add(task);
    void task.then(() => this.bootstraps.delete(task), () => this.bootstraps.delete(task));
    return task;
  }

  private async runBootstrapKeys(signal: AbortSignal, operationId: string, progress: (value: WeChatBootstrapProgress['stage'] | WeChatBootstrapProgress) => void): Promise<void> {
    let currentStage: BootstrapFailureStage = 'prepare';
    let readiness: KeyBootstrapReadiness;
    try { readiness = this.keyBootstrapReadiness(); }
    catch (error) { throw bootstrapBoundaryFailure(error, currentStage, operationId); }
    if (!readiness.available) throw bootstrapBoundaryFailure(new WeChatError(readiness.issue.code, readiness.issue.message, readiness.issue.phase), currentStage, operationId);
    const throwIfCancelledBeforeSpawn = () => {
      if (!signal.aborted) return;
      progress({ operationId, stage: 'cancelled', diagnostic: {
        operationId, stage: 'spawn', spawned: false, failureType: 'cancelled', reasonCode: 'cancelled',
      } });
      throw new WeChatError('key_bootstrap_cancelled', '首次密钥准备已取消；wxkey 尚未启动，输出已隐藏。', 'bootstrap', {
        stage: 'spawn', spawned: false, failureType: 'cancelled',
      });
    };
    throwIfCancelledBeforeSpawn();
    let config: RuntimeConfig;
    try { config = (await this.readConfiguration(await this.configPath())).config; }
    catch (error) { throw bootstrapBoundaryFailure(error, 'prepare', operationId); }
    throwIfCancelledBeforeSpawn();
    currentStage = 'pending_check';
    let wasPending: boolean;
    try { wasPending = await this.hasPendingBootstrap(config.key_config); }
    catch (error) { throw bootstrapBoundaryFailure(error, currentStage, operationId); }
    throwIfCancelledBeforeSpawn();
    currentStage = 'key_check';
    try {
      await readKeyConfiguration(config.key_config);
      invalid('key_config_exists', '已有有效 key_config；为避免覆盖，未启动 wxkey bootstrap。', 'bootstrap');
    } catch (error) {
      if (error instanceof WeChatError && error.wechatCode === 'key_config_invalid' && wasPending) {
        try {
          await preserveUnverifiedKeyConfig(config.key_config);
          await this.clearBootstrapPending(config.key_config);
        } catch (failure) { throw bootstrapBoundaryFailure(failure, 'pending_check', operationId); }
      } else if (!(error instanceof WeChatError) || error.wechatCode !== 'key_preparation_required') {
        throw bootstrapBoundaryFailure(error, currentStage, operationId);
      }
    }
    throwIfCancelledBeforeSpawn();
    const command = join(dirname(config.cli), 'wxkey');
    currentStage = 'prepare';
    try { await access(command, constants.X_OK); }
    catch (error) {
      throwIfCancelledBeforeSpawn();
      throw bootstrapBoundaryFailure(error, currentStage, operationId, 'runtime_not_found');
    }
    throwIfCancelledBeforeSpawn();
    const invocation = wxkeyBootstrapInvocation(command, config.key_config);
    let invocationStarted = false;
    let markerMarked = false;
    try {
      currentStage = 'pending_check';
      try { await this.markBootstrapPending(config.key_config); }
      catch (error) { throw bootstrapBoundaryFailure(error, currentStage, operationId); }
      markerMarked = true;
      currentStage = 'bootstrap';
      const executeBootstrap = async (guarded: WxkeyBootstrapInvocation) => {
        invocationStarted = true;
        const execute = this.wxkeyBootstrapExecutor
          ? this.wxkeyBootstrapExecutor(guarded, signal)
          : runWxkeyBootstrap(this.runtime, guarded, signal, child => this.retireProcess(child), this.hostBootstrap ? () => {
            const shadowDirectory = guarded.env.WXKEY_SHADOW_WECHAT_APP;
            if (!shadowDirectory || !this.hostBootstrap) throw new Error('Host bootstrap boundary unavailable');
            return this.hostBootstrap({ operationId, keyConfig: guarded.keyConfig, shadowDirectory, signal, onProgress: progress });
          } : undefined, stage => progress({ operationId, stage }));
        await execute;
        try { await readKeyConfiguration(guarded.keyConfig); }
        catch (error) {
          const failureType = error instanceof WeChatError && error.wechatCode === 'key_preparation_required' ? 'config_missing'
            : error instanceof WeChatError && error.wechatCode === 'key_config_invalid' ? 'config_invalid' : bootstrapFailureType(error);
          throw bootstrapFailure({ stage: 'config_validation', spawned: this.wxkeyBootstrapExecutor ? 'unknown' : true, failureType,
            ...(bootstrapErrorCode(error) ? { systemCode: bootstrapErrorCode(error)! } : {}) });
        }
      };
      if (this.hostBootstrap && this.hostBootstrapHome) {
        // The host runner owns private app storage and process lifecycle. Do not
        // rename its app or run a second recovery lifecycle in the provider.
        await executeBootstrap({ ...invocation, env: { ...invocation.env,
          WXKEY_SHADOW_WECHAT_APP: join(this.hostBootstrapHome, 'Library/Application Support/wx-mcp/WeChat-shadow.app'),
        } });
      } else {
        await runWithBootstrapSafety(this.runtime, invocation, signal, child => this.retireProcess(child),
          this.bootstrapSafety, operationId, executeBootstrap);
      }
      // This validates structure only. The provider's real status and bounded timeline read
      // remain the completion check, after which the caller invokes completeBootstrapVerification.
      this.pendingBootstrapConfig = { path: config.key_config, marker: this.bootstrapMarker(config.key_config) };
    }
    catch (error) {
      const existingDiagnostic = error instanceof WeChatError ? safeBootstrapDiagnostic(error.diagnostic) : safeRuntimeDiagnostic(error);
      const fallbackDiagnostic = bootstrapBoundaryDiagnostic(error, currentStage, 'bootstrap_failed', operationId,
        invocationStarted ? 'unknown' : false);
      const failureType = signal.aborted ? 'cancelled' : existingDiagnostic?.failureType ?? fallbackDiagnostic.failureType;
      const diagnostic: BootstrapDiagnostic = {
        ...fallbackDiagnostic,
        ...(existingDiagnostic ?? {}),
        operationId,
        stage: signal.aborted ? (existingDiagnostic?.stage ?? 'wait') : (existingDiagnostic?.stage ?? currentStage),
        spawned: existingDiagnostic?.spawned ?? (invocationStarted ? 'unknown' : false),
        failureType,
        reasonCode: signal.aborted ? 'cancelled' : existingDiagnostic?.reasonCode ?? fallbackDiagnostic.reasonCode
          ?? defaultBootstrapReason(existingDiagnostic?.stage ?? currentStage, failureType),
      };
      progress({ operationId, stage: signal.aborted ? 'cancelled' : 'failed', diagnostic });
      let preserved: string | undefined;
      if (invocationStarted) {
        try { preserved = await preserveUnverifiedKeyConfig(config.key_config); } catch { /* Keep the original safe failure. */ }
      }
      if (markerMarked) {
        try {
          if (!invocationStarted || !(await pathIsPresent(config.key_config))) await this.clearBootstrapPending(config.key_config);
        } catch { /* A remaining marker keeps the unverified state fail-closed. */ }
      }
      if (error instanceof WeChatError && ['wxkey_bootstrap_recovery_required', 'key_bootstrap_process_ambiguous', 'key_bootstrap_shadow_running', 'key_bootstrap_shadow_unsafe'].includes(error.wechatCode)) {
        if (preserved) throw new WeChatError(error.wechatCode, `${error.message}；未验证 key_config 保留在 ${preserved}，可重试首次准备。`, error.phase, error.diagnostic);
        throw error;
      }
      if (signal.aborted) {
        progress('cancelled');
        if (this.stop.signal.aborted) throw new WeChatError('provider_closed', '微信 provider 已停止；首次准备已取消。', 'bootstrap');
        const cancelled = new WeChatError('key_bootstrap_cancelled', '首次密钥准备已取消；输出已隐藏，配置将保留为可恢复状态。', 'bootstrap', diagnostic);
        throw cancelled;
      }
      if (error instanceof WeChatError && ['provider_closed', 'key_bootstrap_cancelled'].includes(error.wechatCode)) throw error;
      if (preserved) throw new WeChatError('wxkey_bootstrap_recovery_required', `首次准备失败；未验证 key_config 保留在 ${preserved}，可重试。wxkey 输出已隐藏。`, 'bootstrap', diagnostic);
      throw bootstrapFailure({ ...diagnostic, ...(bootstrapErrorCode(error) ? { systemCode: bootstrapErrorCode(error)! } : {}) });
    }
  }

  async completeBootstrapVerification(verified: boolean): Promise<string | undefined> {
    if (this.finishingBootstrap) return this.finishingBootstrap;
    const pending = this.pendingBootstrapConfig;
    if (!pending) return undefined;
    if (verified) { await this.clearBootstrapPending(pending.path); return undefined; }
    const task = (async () => {
      if (!(await pathIsPresent(pending.path))) { await this.clearBootstrapPending(pending.path); return undefined; }
      // If the file changed after wxkey returned, still preserve it rather than making
      // an unverified config block retry; it remains recoverable at the reported path.
      let preserved: string | undefined;
      try {
        preserved = await preserveUnverifiedKeyConfig(pending.path);
      } catch {
        throw new WeChatError('key_bootstrap_unverified', `真实读取未通过；未验证 key_config 仍保留在 ${pending.path}，未删除或覆盖。修复权限后再重试。`, 'bootstrap');
      }
      try {
        await this.clearBootstrapPending(pending.path);
        return preserved;
      } catch {
        throw new WeChatError('key_bootstrap_unverified', `真实读取未通过；未验证 key_config 已保留在 ${preserved}，但 pending 标记无法清除。修复权限后再重试。`, 'bootstrap');
      }
    })();
    this.finishingBootstrap = task;
    try { return await task; }
    finally { if (this.finishingBootstrap === task) this.finishingBootstrap = undefined; }
  }

  prepare(input: { keyConfig?: string } = {}, signal?: AbortSignal): Promise<Inspection> {
    const task = this.prepareRuntime(input, signal);
    this.preparations.add(task);
    void task.then(() => this.preparations.delete(task), () => this.preparations.delete(task));
    return task;
  }

  private async prepareRuntime(input: { keyConfig?: string }, callerSignal?: AbortSignal): Promise<Inspection> {
    const signal = AbortSignal.any([this.stop.signal, AbortSignal.timeout(180_000), ...(callerSignal ? [callerSignal] : [])]);
    signal.throwIfAborted();
    if (this.environment.platform !== 'darwin' || this.environment.arch !== 'arm64') invalid('platform_unsupported', '本机微信读取组件目前仅支持 macOS arm64。', 'install');
    if (input.keyConfig !== undefined && (typeof input.keyConfig !== 'string' || !isAbsolute(input.keyConfig))) invalid('key_config_invalid', 'keyConfig 需要本机已有配置的绝对路径。', 'install');
    const before = await this.inspect();
    signal.throwIfAborted();
    const keyConfig = input.keyConfig ?? this.config.keyConfig ?? process.env.WORKA_WECHAT_KEY_CONFIG ?? before.keyConfig;
    const runtimeUrl = this.config.runtimeUrl ?? process.env.WORKA_WECHAT_RUNTIME_URL;
    const runtimeArchive = this.config.runtimeArchive ?? process.env.WORKA_WECHAT_RUNTIME_ARCHIVE;
    if (runtimeArchive && !isAbsolute(runtimeArchive)) invalid('runtime_archive_invalid', 'runtimeArchive 需要本机归档的绝对路径。', 'install');
    if (before.runtimeInstalled && !runtimeUrl && !runtimeArchive) {
      const { config } = await this.readConfiguration(before.configFile);
      const next = { ...config, key_config: keyConfig, metadata_state: join(dirname(this.profileConfig), 'metadata') };
      if (before.configFile === this.profileConfig && config.key_config === next.key_config
        && config.metadata_state === next.metadata_state) return before;
      const text = JSON.stringify(next, null, 2) + '\n';
      await this.retireChild(new WeChatError('runtime_reconfigured', '微信读取配置已准备，请重新 check。', 'install'));
      signal.throwIfAborted();
      await mkdir(dirname(this.profileConfig), { recursive: true, mode: 0o700 });
      const temporary = `${this.profileConfig}.${randomUUID()}.next`;
      try { await writeFile(temporary, text, { mode: 0o600, flag: 'wx', signal }); signal.throwIfAborted(); await rename(temporary, this.profileConfig); }
      finally { await rm(temporary, { force: true }); }
      return this.inspect();
    }
    signal.throwIfAborted();
    await this.retireChild(new WeChatError('runtime_reconfigured', '微信读取组件配置已更新，请重新读取。', 'install'));
    signal.throwIfAborted();
    if (!this.runtimeInstaller) invalid('runtime_installer_unavailable', '宿主未提供受限的微信 runtime 安装能力；未启动安装器。', 'install');
    await this.runtimeInstaller({ runtimeDirectory: join(this.assetsRoot, 'runtime'), keyConfig,
      ...(runtimeArchive ? { archive: runtimeArchive } : runtimeUrl ? { url: runtimeUrl } : {}), signal });
    signal.throwIfAborted();
    return this.inspect();
  }

  private fail(error: unknown) {
    this.ready?.reject(error); this.ready = undefined;
    for (const task of this.pending.values()) task.reject(error);
    this.pending.clear();
  }

  private retireProcess(child: ManagedProcess): Promise<void> {
    const previous = this.retired.get(child);
    if (previous) return previous;
    const task = stopManaged(child);
    this.retired.set(child, task);
    this.retirements.add(task);
    // Keep failed retirements until close() so background cleanup cannot look successful.
    void task.then(() => this.retirements.delete(task), () => {});
    return task;
  }

  private retireChild(error: unknown): Promise<void> {
    this.fail(error);
    this.readerGeneration++;
    const child = this.child;
    this.child = undefined;
    this.starting = undefined;
    this.activeFingerprint = undefined;
    for (const stop of this.listeners.splice(0)) stop();
    this.buffer = '';
    return child ? this.retireProcess(child) : Promise.resolve();
  }

  private async start() {
    this.stop.signal.throwIfAborted();
    const inspected = await this.inspect();
    if (inspected.issue) throw new WeChatError(inspected.issue.code, inspected.issue.message, inspected.issue.phase);
    await Promise.all(this.retirements);
    this.stop.signal.throwIfAborted();
    if (this.child && this.activeFingerprint !== inspected.fingerprint) await this.retireChild(new WeChatError('runtime_reconfigured', '微信账号或读取配置已变化，请重新 check。', 'preflight'));
    if (this.starting) return this.starting;
    const generation = this.readerGeneration;
    const task = this.starting = (async () => {
      const { config } = await this.readConfiguration(inspected.configFile);
      const stateRoot = dirname(this.profileConfig);
      await mkdir(stateRoot, { recursive: true, mode: 0o700 });
      const child = await this.runtime.subprocess.spawn({
        command: config.python,
        args: ['-B', join(this.assetsRoot, 'bridge/mcp_bridge.py'), inspected.configFile],
        env: { PYTHONDONTWRITEBYTECODE: '1' }, cwd: stateRoot, network: 'deny',
      });
      if (this.stop.signal.aborted || generation !== this.readerGeneration) {
        await this.retireProcess(child);
        this.stop.signal.throwIfAborted();
        throw new WeChatError('runtime_reconfigured', '微信读取配置在启动期间已变化，请重新读取。', 'startup');
      }
      this.child = child; this.activeFingerprint = inspected.fingerprint;
      const ready = new Promise<void>((resolve, reject) => { this.ready = { resolve, reject }; });
      const decoder = new StringDecoder('utf8');
      const onData = (chunk: string | Uint8Array) => {
        if (this.child !== child) return;
        this.buffer += typeof chunk === 'string' ? chunk : decoder.write(Buffer.from(chunk));
        if (this.buffer.length > 16 * 1024 * 1024) { void this.retireChild(new WeChatError('reader_response_too_large', '微信读取组件响应超过允许大小。', 'protocol')).catch(() => {}); return; }
        let end: number;
        while ((end = this.buffer.indexOf('\n')) >= 0) {
          const line = this.buffer.slice(0, end); this.buffer = this.buffer.slice(end + 1);
          try {
            const row = JSON.parse(line);
            if (row.ready === true) { this.ready?.resolve(); this.ready = undefined; continue; }
            const code = safeIdentifier(row.code) ?? 'reader_failed';
            const phase = safeIdentifier(row.phase) ?? 'read';
            const detail = safeIdentifier(row.cause);
            const failure = new WeChatError(code, appDataAccessRequired({ code, phase, message: '' }) ? appDataAccessMessage : `微信读取组件 ${phase} 失败：${code}${detail ? `（${detail}）` : ''}。`, phase);
            if (row.startup === true) { void this.retireChild(failure).catch(() => {}); return; }
            const task = this.pending.get(row.id);
            if (!task) continue;
            this.pending.delete(row.id);
            if (row.ok === true && typeof row.identity === 'string' && row.data && typeof row.data === 'object') task.resolve({ identity: row.identity, data: row.data });
            else task.reject(failure);
          } catch { void this.retireChild(new WeChatError('reader_protocol_invalid', '微信读取组件返回了无效的协议数据。', 'protocol')).catch(() => {}); return; }
        }
      };
      if (child.stdout.onData) this.listeners.push(child.stdout.onData(onData));
      else { child.stdout.on?.('data', onData); this.listeners.push(() => { child.stdout.off?.('data', onData); }); }
      void child.wait().then(result => {
        if (this.child === child) return this.retireChild(new WeChatError('reader_exited', `微信读取组件已退出（${result.code ?? result.signal ?? 'unknown'}）。`, 'startup'));
      }, error => { if (this.child === child) return this.retireChild(error); }).catch(() => {});
      const timeout = setTimeout(() => { void this.retireChild(new WeChatError('reader_start_timeout', '微信读取组件启动超时，未操作微信登录。', 'startup')).catch(() => {}); }, 35_000);
      try { await ready; } finally { clearTimeout(timeout); }
    })();
    this.starts.add(task);
    try { await task; }
    catch (error) { if (this.starting === task) this.starting = undefined; throw error; }
    finally { this.starts.delete(task); }
  }

  async call(tool: ReadTool, input: Record<string, unknown>, signal?: AbortSignal): Promise<ReadResult> {
    if (!['status', 'sessions', 'timeline', 'read_events', 'read_attachments', 'authorize_data'].includes(tool)) invalid('tool_not_allowed', '微信 provider 只提供本机只读工具。', 'read');
    signal?.throwIfAborted();
    await this.start();
    signal?.throwIfAborted();
    const child = this.child;
    if (!child) invalid('reader_unavailable', '微信读取组件尚未启动。', 'startup');
    const id = ++this.nextId;
    return new Promise<ReadResult>((resolve, reject) => {
      const cleanup = () => { clearTimeout(timeout); signal?.removeEventListener('abort', abort); this.pending.delete(id); };
      const abort = () => {
        cleanup(); reject(signal?.reason ?? new Error('微信读取已取消'));
        // Cancelling an explicit directory picker must also dismiss its native window.
        if (tool === 'authorize_data') void this.retireChild(new WeChatError('app_data_access_cancelled', appDataAccessMessage, 'authorization')).catch(() => {});
      };
      const timeout = setTimeout(() => {
        const error = new WeChatError('reader_timeout', `微信 ${tool} 读取超时。`, tool);
        cleanup(); reject(error);
        void this.retireChild(error).catch(() => {});
      }, tool === 'authorize_data' ? 5 * 60_000 : 35_000);
      this.pending.set(id, { resolve: result => { cleanup(); resolve(result); }, reject: error => { cleanup(); reject(error); } });
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) { abort(); return; }
      Promise.resolve(child.stdin.write(JSON.stringify({ id, tool, input }) + '\n')).catch(error => { cleanup(); reject(new WeChatError('reader_write_failed', `无法向微信读取组件提交 ${tool} 请求：${(error as Error).name ?? 'Error'}。`, 'protocol')); });
    });
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.stop.abort(new WeChatError('provider_closed', '微信 provider 已停止。', 'lifecycle'));
    const retiring = this.retireChild(this.stop.signal.reason);
    this.closing = (async () => {
      // Accepted starts/installations may still be receiving a managed child handle.
      await Promise.allSettled([retiring, ...this.starts, ...this.preparations, ...this.bootstraps]);
      const results = await Promise.allSettled(this.retirements);
      const errors = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
      if (errors.length) throw new AggregateError(errors.map(result => result.reason), 'Worka 微信子进程退出未确认');
    })();
    return this.closing;
  }
}

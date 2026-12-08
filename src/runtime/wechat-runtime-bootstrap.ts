import { createHash } from 'node:crypto';
import { chmod, link, lstat, mkdir, readFile, realpath, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { SubprocessHandle, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess';
import type { ManagedProcess } from './types';
import runtimeRelease from '../../providers/wechat/runtime/release.json';

export type WeChatBootstrapProgress = {
  operationId: string;
  stage: 'accepted' | 'spawned' | 'exited' | 'cancelled' | 'failed';
  diagnostic?: WeChatBootstrapDiagnostic;
  exitCode?: number;
  signal?: string;
};

export type WeChatBootstrapFailureType = 'permission_denied' | 'not_found' | 'timeout' | 'cancelled' | 'host_rejected'
  | 'nonzero_exit' | 'signal_exit' | 'config_missing' | 'config_invalid' | 'preflight_failed' | 'bootstrap_failed' | 'unknown';
export type WeChatBootstrapReasonCode = 'runner_unavailable' | 'request_invalid'
  | 'provider_directory_changed' | 'runtime_config_mismatch' | 'runtime_receipt_invalid' | 'wxkey_executable_invalid'
  | 'wxkey_receipt_mismatch' | 'shadow_path_mismatch' | 'bootstrap_storage_invalid' | 'permission_denied'
  | 'bootstrap_directory_changed' | 'bootstrap_root_invalid' | 'key_config_conflict'
  | 'runtime_not_found' | 'runner_timeout' | 'host_rejected' | 'spawn_failed' | 'wait_failed'
  | 'cancelled' | 'nonzero_exit' | 'signal_exit' | 'key_config_missing' | 'key_config_invalid'
  | 'prepare_failed' | 'pending_check_failed' | 'key_check_failed' | 'process_snapshot_failed'
  | 'process_ownership_ambiguous' | 'shadow_process_running' | 'shadow_path_unsafe' | 'bootstrap_failed' | 'key_config_exists' | 'unknown';
export type WeChatBootstrapDiagnostic = {
  stage: 'prepare' | 'pending_check' | 'key_check' | 'process_snapshot' | 'bootstrap'
    | 'spawn' | 'stream_setup' | 'wait' | 'exit' | 'config_validation' | 'executor';
  spawned: boolean | 'unknown';
  failureType: WeChatBootstrapFailureType;
  reasonCode?: WeChatBootstrapReasonCode;
  operationId?: string;
  systemCode?: 'EACCES' | 'EPERM' | 'ENOENT' | 'ETIMEDOUT';
  exitCode?: number;
  signal?: string;
};

export type WeChatBootstrapRequest = {
  operationId: string;
  keyConfig: string;
  shadowDirectory: string;
  signal: AbortSignal;
  onProgress?: (progress: WeChatBootstrapProgress) => void;
};

export type WeChatBootstrapSpawner = (request: WeChatBootstrapRequest) => Promise<ManagedProcess>;
type Spawn = (spec: SubprocessSpawnSpec, workspaceRoot: string) => Promise<SubprocessHandle>;

// Build-time release metadata is inlined with the host; a writable profile cannot choose this pin.
const RUNTIME_VERSION = runtimeRelease.version;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHADOW_RELATIVE_PATH = 'Library/Application Support/wx-mcp/WeChat-shadow.app';

/**
 * Host-owned, one-shot wxkey runner. The provider can name only the generated
 * operation and its fixed output paths; it cannot choose a command or sandbox
 * root. wxkey writes into the operation directory, and the host moves the
 * resulting config to the fixed provider path after the child exits.
 */
export function createWeChatRuntimeBootstrapSpawner(dataRoot: string, spawn?: Spawn): {
  readonly bootstrapHome: string;
  readonly spawn: WeChatBootstrapSpawner;
} {
  const root = resolve(dataRoot);
  const providerDirectory = join(root, 'providers/worka-wechat');
  const bootstrapHome = join(providerDirectory, '.wxkey-bootstrap');
  const expectedKeyConfig = join(providerDirectory, 'key_config.json');

  return {
    bootstrapHome,
    spawn: async request => {
      notify(request, 'accepted');
      let spawned = false;
      let stage: WeChatBootstrapDiagnostic['stage'] = 'bootstrap';
      try {
        if (!spawn) throw safeError('runner_unavailable');
        if (!request || !UUID.test(request.operationId) || !request.signal
          || resolve(request.keyConfig) !== expectedKeyConfig) throw safeError('request_invalid');
        request.signal.throwIfAborted();

        const canonicalDataRoot = await realpath(root);
        const canonicalProviderDirectory = await requireDirectory(providerDirectory);
        if (canonicalProviderDirectory !== join(canonicalDataRoot, 'providers/worka-wechat')) throw safeError('provider_directory_changed');
        const configPath = join(canonicalProviderDirectory, 'runtime.json');
        const config = JSON.parse(await readRegularFile(configPath));
        const runtimeRoot = join(root, 'components/worka-wechat', RUNTIME_VERSION);
        const canonicalRuntimeRoot = await requireDirectory(runtimeRoot);
        if (canonicalRuntimeRoot !== join(canonicalDataRoot, 'components/worka-wechat', RUNTIME_VERSION) || config?.key_config !== expectedKeyConfig
          || config?.cli !== join(runtimeRoot, 'bin/wechat-cli')) throw safeError('runtime_config_mismatch');

        const receipt = JSON.parse(await readRegularFile(join(runtimeRoot, 'receipt.json')));
        const wxkey = join(runtimeRoot, 'bin/wxkey');
        const wxkeyReceipt = receipt?.files?.['bin/wxkey'];
        if (receipt?.schemaVersion !== 1 || receipt?.version !== RUNTIME_VERSION || receipt?.platform !== 'darwin'
          || receipt?.arch !== 'arm64' || typeof wxkeyReceipt?.sha256 !== 'string'
          || !/^[a-f0-9]{64}$/.test(wxkeyReceipt.sha256) || wxkeyReceipt.executable !== true) {
          throw safeError('runtime_receipt_invalid');
        }
        const wxkeyPath = await realpath(wxkey);
        const wxkeyStat = await lstat(wxkey);
        if (wxkeyPath !== join(canonicalRuntimeRoot, 'bin/wxkey') || !wxkeyStat.isFile() || wxkeyStat.isSymbolicLink()
          || !(wxkeyStat.mode & 0o111)) throw safeError('wxkey_executable_invalid');
        const wxkeyHash = createHash('sha256').update(await readFile(wxkey)).digest('hex');
        if (wxkeyHash !== wxkeyReceipt.sha256) throw safeError('wxkey_receipt_mismatch');

        const operationRoot = join(bootstrapHome, request.operationId);
        const expectedShadow = join(bootstrapHome, SHADOW_RELATIVE_PATH);
        if (resolve(request.shadowDirectory) !== expectedShadow) throw safeError('shadow_path_mismatch');
        const canonicalBootstrapHome = await ensurePrivateDirectory(bootstrapHome);
        if (canonicalBootstrapHome !== join(canonicalProviderDirectory, '.wxkey-bootstrap')) throw safeError('bootstrap_directory_changed');
        await mkdir(operationRoot, { recursive: false, mode: 0o700 });
        const operationStat = await lstat(operationRoot);
        if (!operationStat.isDirectory() || operationStat.isSymbolicLink() || await realpath(operationRoot) !== join(canonicalBootstrapHome, request.operationId)) {
          throw safeError('bootstrap_root_invalid');
        }

        const stagedKeyConfig = join(operationRoot, 'key_config.json');
        const spec: SubprocessSpawnSpec = {
          argv: [wxkey, 'bootstrap', '--config', stagedKeyConfig],
          cwd: operationRoot,
          env: {
            WXKEY_NO_ELEVATE: '1',
            WXKEY_SHADOW_WECHAT_APP: expectedShadow,
            WXKEY_KEEP_SHADOW_WECHAT: '0',
            WXKEY_NO_REOPEN_ORIGINAL_WECHAT: '0',
          },
          signal: request.signal,
          graceMs: 1_500,
          stdio: { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
        };
        request.signal.throwIfAborted();
        let handle: SubprocessHandle;
        stage = 'spawn';
        try { handle = await spawn(spec, canonicalBootstrapHome); }
        catch (error) { throw Object.assign(safeError('spawn_failed'), { cause: error }); }
        spawned = true;
        stage = 'stream_setup';
        handle.stdout?.on('data', discardOutput);
        handle.stderr?.on('data', discardOutput);
        notify(request, 'spawned');
        return hostManagedProcess(handle, async result => {
          try {
            if (request.signal.aborted) {
              await preserveStagedKey(stagedKeyConfig, `${expectedKeyConfig}.unverified-${request.operationId}`);
              notify(request, 'cancelled', undefined, {
                operationId: request.operationId, stage: 'wait', spawned: true, failureType: 'cancelled', reasonCode: 'cancelled',
              });
              return result;
            }
            // A failed child may leave no config or a partial config. Keep any
            // staged file private to this operation and return the real exit
            // result instead of masking it with a config publication failure.
            if (result.code === 0 && !result.signal) await publishStagedKey(stagedKeyConfig, expectedKeyConfig, request.operationId);
            notify(request, 'exited', result);
            return result;
          } catch (error) {
            const base = runnerDiagnostic(error, request.operationId, request.signal.aborted);
            const diagnostic: WeChatBootstrapDiagnostic = { ...base,
              stage: request.signal.aborted ? 'wait' : 'config_validation', spawned: true,
              reasonCode: base.reasonCode === 'unknown' ? 'key_config_invalid' : base.reasonCode,
              failureType: request.signal.aborted ? 'cancelled' : base.failureType,
            };
            notify(request, request.signal.aborted ? 'cancelled' : 'failed', undefined, diagnostic);
            throw safeBootstrapError(diagnostic);
          }
        }, error => {
          const base = runnerDiagnostic(error, request.operationId, request.signal.aborted);
          const diagnostic: WeChatBootstrapDiagnostic = { ...base, stage: 'wait', spawned: true,
            reasonCode: request.signal.aborted ? 'cancelled' : (base.reasonCode === 'unknown' ? 'wait_failed' : base.reasonCode),
            failureType: request.signal.aborted ? 'cancelled' : base.failureType };
          notify(request, request.signal.aborted ? 'cancelled' : 'failed', undefined, diagnostic);
          return safeBootstrapError(diagnostic);
        });
      } catch (error) {
        const base = runnerDiagnostic(error, request?.operationId, request?.signal?.aborted === true, stage);
        const diagnostic: WeChatBootstrapDiagnostic = { ...base, stage: spawned ? 'stream_setup' : stage, spawned };
        notify(request, request?.signal?.aborted ? 'cancelled' : 'failed', undefined, diagnostic);
        throw safeBootstrapError(diagnostic);
      }
    },
  };
}

const discardOutput = () => {};

function notify(request: WeChatBootstrapRequest | undefined, stage: WeChatBootstrapProgress['stage'], result?: { code: number | null; signal?: string }, diagnostic?: WeChatBootstrapDiagnostic): void {
  try {
    if (!request || !UUID.test(request.operationId)) return;
    request.onProgress?.({ operationId: request.operationId, stage,
      ...(diagnostic ? { diagnostic } : {}),
      ...(safeExitCode(result?.code) === undefined ? {} : { exitCode: safeExitCode(result?.code) }),
      ...(safeSignal(result?.signal) ? { signal: safeSignal(result?.signal)! } : {}) });
  } catch { /* Progress projection cannot change bootstrap execution. */ }
}

function safeError(reasonCode: WeChatBootstrapReasonCode): Error {
  return Object.assign(new Error('微信首次准备执行器失败；详细输出已隐藏。'), { bootstrapReasonCode: reasonCode });
}

function runnerDiagnostic(error: unknown, operationId: string | undefined, cancelled: boolean,
  stage: WeChatBootstrapDiagnostic['stage'] = 'spawn'): WeChatBootstrapDiagnostic {
  const cause = (error as { cause?: unknown } | undefined)?.cause;
  const code = (error as NodeJS.ErrnoException | undefined)?.code ?? (cause as NodeJS.ErrnoException | undefined)?.code;
  const reason = (error as { bootstrapReasonCode?: unknown } | undefined)?.bootstrapReasonCode;
  let failureType: WeChatBootstrapFailureType = 'unknown';
  let reasonCode: WeChatBootstrapReasonCode = typeof reason === 'string' && REASON_CODES.has(reason as WeChatBootstrapReasonCode)
    ? reason as WeChatBootstrapReasonCode : 'unknown';
  if (cancelled) { failureType = 'cancelled'; reasonCode = 'cancelled'; }
  else if (code === 'EACCES' || code === 'EPERM') { failureType = 'permission_denied'; reasonCode = 'permission_denied'; }
  else if (code === 'ENOENT') { failureType = 'not_found'; reasonCode = 'runtime_not_found'; }
  else if (code === 'ETIMEDOUT' || (error instanceof Error && error.name === 'TimeoutError')) { failureType = 'timeout'; reasonCode = 'runner_timeout'; }
  else if ((error instanceof Error && error.name === 'OperationRejectedError') || (cause instanceof Error && cause.name === 'OperationRejectedError')) { failureType = 'host_rejected'; reasonCode = 'host_rejected'; }
  else if (reasonCode === 'runner_unavailable' || reasonCode === 'host_rejected') failureType = 'host_rejected';
  else if (['request_invalid', 'provider_directory_changed', 'runtime_config_mismatch', 'runtime_receipt_invalid',
    'bootstrap_directory_changed', 'bootstrap_root_invalid', 'bootstrap_storage_invalid', 'key_config_conflict',
    'wxkey_executable_invalid', 'wxkey_receipt_mismatch', 'shadow_path_mismatch'].includes(reasonCode)) failureType = 'config_invalid';
  else if (reasonCode === 'key_config_missing') failureType = 'config_missing';
  else if (reasonCode === 'prepare_failed' || reasonCode === 'pending_check_failed' || reasonCode === 'key_check_failed'
    || reasonCode === 'process_snapshot_failed' || reasonCode === 'process_ownership_ambiguous'
    || reasonCode === 'shadow_process_running' || reasonCode === 'shadow_path_unsafe') failureType = 'preflight_failed';
  else if (reasonCode === 'bootstrap_failed') failureType = 'bootstrap_failed';
  else if (reasonCode === 'spawn_failed') failureType = 'unknown';
  else if (reasonCode === 'cancelled') failureType = 'cancelled';
  else if (reasonCode === 'unknown') reasonCode = 'spawn_failed';
  return {
    stage, spawned: false, failureType, reasonCode,
    ...(operationId && UUID.test(operationId) ? { operationId } : {}),
    ...(typeof code === 'string' && ['EACCES', 'EPERM', 'ENOENT', 'ETIMEDOUT'].includes(code) ? { systemCode: code as WeChatBootstrapDiagnostic['systemCode'] } : {}),
  };
}

const REASON_CODES = new Set<WeChatBootstrapReasonCode>([
  'runner_unavailable', 'request_invalid', 'provider_directory_changed', 'runtime_config_mismatch', 'runtime_receipt_invalid',
  'bootstrap_directory_changed', 'bootstrap_root_invalid', 'key_config_conflict',
  'wxkey_executable_invalid', 'wxkey_receipt_mismatch', 'shadow_path_mismatch', 'bootstrap_storage_invalid', 'permission_denied',
  'runtime_not_found', 'runner_timeout', 'host_rejected', 'spawn_failed', 'wait_failed', 'cancelled', 'nonzero_exit',
  'signal_exit', 'key_config_missing', 'key_config_invalid', 'prepare_failed', 'pending_check_failed', 'key_check_failed',
  'process_snapshot_failed', 'process_ownership_ambiguous', 'shadow_process_running', 'shadow_path_unsafe', 'bootstrap_failed',
  'key_config_exists', 'unknown',
]);

function safeBootstrapError(diagnostic: WeChatBootstrapDiagnostic): Error {
  return Object.assign(new Error('受限的微信首次准备执行器未能启动；详细输出已隐藏。'), { bootstrapDiagnostic: diagnostic });
}

function safeExitCode(code: unknown): number | undefined {
  return Number.isSafeInteger(code) && (code as number) >= 0 && (code as number) <= 255 ? code as number : undefined;
}

function safeSignal(value: unknown): string | undefined {
  return typeof value === 'string' && /^SIG[A-Z0-9]+$/.test(value) ? value : undefined;
}

async function readRegularFile(path: string): Promise<string> {
  const stat = await lstat(path);
  if (!stat.isFile() || stat.isSymbolicLink()) throw safeError('bootstrap_storage_invalid');
  return readFile(path, 'utf8');
}

async function requireDirectory(path: string): Promise<string> {
  const stat = await lstat(path);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw safeError('bootstrap_storage_invalid');
  return realpath(path);
}

async function ensurePrivateDirectory(path: string): Promise<string> {
  await mkdir(path, { recursive: true, mode: 0o700 });
  return requireDirectory(path);
}

async function publishStagedKey(stagedPath: string, finalPath: string, operationId: string): Promise<void> {
  let stagedStat;
  try { stagedStat = await lstat(stagedPath); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw safeError('key_config_missing');
    throw error;
  }
  if (!stagedStat.isFile() || stagedStat.isSymbolicLink()) throw safeError('key_config_invalid');
  if (!await preserveStagedKey(stagedPath, finalPath)) {
    await preserveStagedKey(stagedPath, `${finalPath}.unverified-${operationId}`);
    throw Object.assign(safeError('key_config_conflict'), { code: 'EEXIST' });
  }
}

/** Hard-link so an existing config can never be overwritten. */
async function preserveStagedKey(stagedPath: string, destination: string): Promise<boolean> {
  let stat;
  try { stat = await lstat(stagedPath); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
  if (!stat.isFile() || stat.isSymbolicLink()) throw safeError('key_config_invalid');
  await chmod(stagedPath, 0o600);
  try { await link(stagedPath, destination); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  }
  await chmod(destination, 0o600);
  await unlink(stagedPath);
  return true;
}

function hostManagedProcess(handle: SubprocessHandle, finalize: (result: { code: number | null; signal?: string }) => Promise<{ code: number | null; signal?: string }>, onFailure: (error: unknown) => Error): ManagedProcess {
  let result: Promise<{ code: number | null; signal?: string }> | undefined;
  const wait = () => result ??= handle.done.then(async outcome => finalize({
    code: outcome.exitCode,
    ...(outcome.signal ? { signal: outcome.signal } : {}),
  }), error => { throw onFailure(error); });
  return {
    stdin: { write: () => Promise.resolve(), end: () => {} },
    stdout: handle.stdout ?? { on: () => undefined },
    stderr: handle.stderr,
    wait,
    kill: () => { handle.terminate(); },
  };
}

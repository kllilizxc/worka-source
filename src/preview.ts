import { dependencyKey } from './core/query-dependencies';
import type { Readable, Writable } from 'node:stream';
import {parsePreviewProgress,type PreviewProgress} from '@dsh-workbench/runtime/internal'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { createConnection, createServer } from 'node:net'
import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { createHash } from 'node:crypto'
import type { CoreStore } from './core/store'
import type { ExecutionRef, JsonValue, RecordSnapshot } from './core/types'
import { CloudControlError } from './cloud-control'

const PREVIEW_KEY_PREFIX = 'preview:'
const DEFAULT_READINESS_TIMEOUT_MS = 10_000
// Large dev servers render their first page slowly; a short probe would never see them ready.
const DEFAULT_PROBE_TIMEOUT_MS = 5_000
const DEFAULT_POLL_INTERVAL_MS = 50
const LOG_LIMIT_BYTES = 64 * 1024

/** The input needed to launch one preview process. */
export interface PreviewStartInput {
  readonly key: string
  readonly noteId?: string
  readonly cwd: string
  readonly argv: readonly string[]
  readonly url: string
  readonly revision: string
  readonly readinessPath?: string
  /** Per-launch readiness deadline; overrides the manager default. */
  readonly readinessTimeoutMs?: number
  /** Explicit environment for this process; values are never persisted, only their digest. */
  readonly env?: Readonly<Record<string, string>>
  /** `http` (default) waits for a 2xx response; `tcp` waits for the port to accept connections. */
  readonly readiness?: 'http' | 'tcp'
  /** Full stdout/stderr is appended here; the record keeps a bounded tail. */
  readonly logPath?: string
  /**
   * Record an execution for run history (default). Long-lived preview services
   * pass false: they must not hold the host's active-execution budget that
   * model and action runs depend on.
   */
  readonly audit?: boolean
}

export type PreviewStatus = 'starting' | 'ready' | 'stopping' | 'stopped' | 'failed' | 'unknown'

/** Durable facts about one preview launch. */
export interface PreviewRecord extends Record<string, JsonValue | undefined> {
  readonly key: string
  readonly noteId?: string
  readonly cwd: string
  readonly argv: readonly string[]
  readonly url: string
  readonly revision: string
  readonly readinessPath?: string
  readonly readiness?: 'http' | 'tcp'
  readonly logPath?: string
  readonly envDigest?: string
  readonly status: PreviewStatus
  /** The durable execution reference for this launch attempt. */
  readonly executionId: string
  readonly startedAt: number
  readonly updatedAt: number
  readonly readyAt?: number
  readonly stoppedAt?: number
  readonly exitCode?: number | null
  readonly signal?: string
  readonly error?: string
  /** Bounded stdout/stderr tail captured when the process exits. */
  readonly progress?: PreviewProgress
  readonly log?: string
}

export type PreviewSnapshot = RecordSnapshot<PreviewRecord>

/** Minimal spawn specification consumed by HarnessAdapter.native.spawn. */
export interface PreviewSpawnSpec {
  readonly argv: readonly string[]
  readonly cwd: string
  readonly stdio: {
    readonly stdin: 'ignore' | 'pipe'
    readonly stdout: 'pipe' | { readonly maxBytes: number }
    readonly stderr: 'pipe' | { readonly maxBytes: number }
  }
  readonly graceMs: number
  readonly env?: Readonly<Record<string, string>>
}

export interface PreviewOutputRead {
  readonly text: string
}

export interface PreviewOutputReader {
  readFrom(fromByte: number): PreviewOutputRead
}

/** Structural subset of the Harness managed subprocess handle used here. */
export interface PreviewProcess {
  readonly stdin?: Writable;
  readonly stdout?: Readable;
  readonly stderr?: Readable;
  readonly done: Promise<{ readonly exitCode: number | null; readonly signal: string | null }>
  readonly collected?: {
    readonly stdout?: PreviewOutputReader
    readonly stderr?: PreviewOutputReader
  }
  terminate(): void | Promise<void>
  waitForExit?(signal?: AbortSignal): Promise<boolean>
}

export interface PreviewCommandOptions {
  readonly cwd: string
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly signal?: AbortSignal
  readonly timeout?: number
  readonly maxBuffer?: number
  readonly input?: string
}
export type PreviewCommandRunner = (command: string, args: readonly string[], options: PreviewCommandOptions) => Promise<{stdout: string; stderr: string}>;

/** Structural native process seam; the manager never imports a Bun API. */
export interface PreviewNative {
  /** Previews run unconfined: the author verified this exact command in their own shell. */
  spawn(spec: PreviewSpawnSpec, workspaceRoot: string, options?: { confine?: boolean }): Promise<PreviewProcess> | PreviewProcess
}

/** The process manager needs records and optional execution auditing, not a host. */
export type PreviewStore = Pick<CoreStore, 'ready' | 'readRecord' | 'writeRecord' | 'updateRecord' | 'deleteRecord' | 'scanRecords' | 'saveExecution' | 'getExecutionMeta' | 'updateExecution'> & {
  readonly dependencies: Pick<CoreStore['dependencies'], 'read' | 'source'>
}

export interface PreviewManagerOptions {
  readonly core: PreviewStore
  readonly native: PreviewNative
  readonly now?: () => number
  readonly readinessTimeoutMs?: number
  readonly probeTimeoutMs?: number
  readonly pollIntervalMs?: number
  readonly graceMs?: number
  readonly onError?: (error: unknown, key?: string) => void
}

interface ParsedLocalUrl {
  readonly value: URL
  readonly hosts: readonly string[]
  readonly port: number
}

interface PreviewEntry {
  progress?:PreviewProgress
  progressLine?:string
  outputText?:string
  readonly input: PreviewStartInput
  readonly executionId: string
  process: PreviewProcess
  done: Promise<void>
  readyPromise: Promise<PreviewSnapshot>
  ready: boolean
  exited: boolean
  stopRequested: boolean
  failure?: string
  snapshot?: PreviewSnapshot
}

interface PendingStart {
  readonly controller: AbortController
  readonly input: PreviewStartInput
  readonly promise: Promise<PreviewSnapshot>
}

/**
 * Owns real preview subprocesses while keeping only durable, inspectable facts
 * in the workbench store.  A process handle is intentionally never persisted:
 * after a host restart, the old record is recoverable only as `unknown`.
 */
export class PreviewManager {
  /** Persisted readiness is not authority to expose a port after a restart. */
  isLive(key: string, executionId: string): boolean {
    const entry = this.entries.get(key);
    return !this.closing && !!entry && entry.executionId === executionId && entry.ready && !entry.exited && !entry.stopRequested;
  }
  private readonly core: PreviewStore
  private readonly native: PreviewNative
  private readonly now: () => number
  private readonly readinessTimeoutMs: number
  private readonly probeTimeoutMs: number
  private readonly pollIntervalMs: number
  private readonly graceMs: number
  private readonly onError?: (error: unknown, key?: string) => void
  private readonly entries = new Map<string, PreviewEntry>()
  private readonly starts = new Map<string, PendingStart>()
  private readonly commands = new Set<{controller: AbortController; promise: Promise<unknown>}>()
  private closed = false
  private closing = false
  private paused = false
  private readonly watchers = new Set<(record: PreviewRecord) => void>()
  private closePromise: Promise<void> | undefined
  private restorePromise: Promise<void> | undefined

  constructor(options: PreviewManagerOptions) {
    this.core = options.core
    this.native = options.native
    this.now = options.now ?? Date.now
    this.readinessTimeoutMs = options.readinessTimeoutMs ?? DEFAULT_READINESS_TIMEOUT_MS
    this.probeTimeoutMs = options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS
    this.graceMs = options.graceMs ?? 3_000
    for (const [name, value] of [
      ['readinessTimeoutMs', this.readinessTimeoutMs],
      ['probeTimeoutMs', this.probeTimeoutMs],
      ['pollIntervalMs', this.pollIntervalMs],
      ['graceMs', this.graceMs],
    ] as const) {
      if (!Number.isFinite(value) || value <= 0) throw new TypeError(`${name} must be a positive finite number`)
    }
  }

  pause(): void {
    this.paused = true
  }

  async parkSnapshot(): Promise<{ idle: boolean; nextWakeAt: number | null }> {
    return {
      idle: this.entries.size === 0 && this.starts.size === 0 && this.commands.size === 0 && !this.restorePromise,
      nextWakeAt: null,
    }
  }

  resume(): void {
    this.paused = false
  }

  /** Finite preview work uses DSH ownership too: cancellation kills its entire process group. */
  readonly runCommand: PreviewCommandRunner = (command, args, options) => {
    this.ensureOpen();
    if (this.paused) throw new CloudControlError(503, 'Workspace is preparing to sleep');
    const controller = new AbortController();
    const signal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;
    const timer = setTimeout(() => controller.abort(new Error('预览命令执行超时')), options.timeout ?? 120000);
    timer.unref?.();
    const run = {controller, promise: Promise.resolve() as Promise<unknown>};
    const promise = (async () => {
      signal.throwIfAborted();
      const env = options.env && Object.fromEntries(Object.entries(options.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
      const child = await this.native.spawn({argv: [command, ...args], cwd: options.cwd, env, graceMs: this.graceMs,
        stdio: {stdin: options.input === undefined ? 'ignore' : 'pipe', stdout: 'pipe', stderr: 'pipe'}}, options.cwd, {confine: false});
      let stdout = '', stderr = '', bytes = 0;
      const collect = (kind: 'stdout' | 'stderr', chunk: Buffer) => {
        bytes += chunk.byteLength;
        if (bytes > (options.maxBuffer ?? 32 * 1024 * 1024)) {controller.abort(new Error('预览命令输出超过限制')); return;}
        if (kind === 'stdout') stdout += chunk.toString(); else stderr += chunk.toString();
      };
      child.stdout?.on('data', chunk => collect('stdout', chunk));
      child.stderr?.on('data', chunk => collect('stderr', chunk));
      let terminating: Promise<void> | undefined;
      const cancel = () => {terminating ??= Promise.resolve().then(() => child.terminate()).then(() => undefined); void terminating.catch(() => undefined);};
      signal.addEventListener('abort', cancel, {once: true});
      child.stdin?.on('error', () => {}); // Early exit can close stdin before the context is consumed.
      if (options.input !== undefined) child.stdin?.end(signal.aborted ? undefined : options.input);
      if (signal.aborted) cancel();
      try {
        const outcome = await child.done;
        if (terminating) await terminating;
        // The leader may exit while its subprocesses remain in the managed range.
        if (child.waitForExit) await child.waitForExit();
        signal.throwIfAborted();
        if (outcome.exitCode !== 0) throw Object.assign(new Error(`预览命令退出：${command} (${outcome.exitCode ?? outcome.signal})`), {stdout, stderr, code: outcome.exitCode});
        return {stdout, stderr};
      } finally {signal.removeEventListener('abort', cancel);}
    })();
    run.promise = promise;
    this.commands.add(run);
    return promise.finally(() => {clearTimeout(timer); this.commands.delete(run);});
  }

  /**
   * Start or reuse a preview.  Matching an in-memory process is the only
   * reuse path; persisted records are never treated as live process handles.
   */
  async start(input: PreviewStartInput): Promise<PreviewSnapshot> {
    this.ensureOpen()
    if (this.paused) throw new CloudControlError(503, 'Workspace is preparing to sleep')
    await this.core.ready
    this.ensureOpen()
    if (this.paused) throw new CloudControlError(503, 'Workspace is preparing to sleep')
    const normalized = normalizeInput(input)
    const parsedUrl = parseLocalUrl(normalized.url)
    const readinessUrl = readinessUrlFor(parsedUrl.value, normalized.readinessPath)
    const pending = this.starts.get(normalized.key)
    if (pending) {
      if (sameLaunch(pending.input, normalized)) return pending.promise
      await pending.promise.catch(() => undefined)
    }
    const controller = new AbortController()
    const operation = this.startFresh(normalized, parsedUrl, readinessUrl, controller.signal)
    this.starts.set(normalized.key, { input: normalized, promise: operation, controller })
    try {
      return await operation
    } finally {
      if (this.starts.get(normalized.key)?.promise === operation) this.starts.delete(normalized.key)
    }
  }

  private async startFresh(
    normalized: PreviewStartInput,
    parsedUrl: ParsedLocalUrl,
    readinessUrl: URL,
    signal: AbortSignal,
  ): Promise<PreviewSnapshot> {
    this.ensureOpen()
    if (this.paused) throw new CloudControlError(503, 'Workspace is preparing to sleep')
    const existing = this.entries.get(normalized.key)
    if (existing) {
      if (!existing.stopRequested && sameLaunch(existing.input, normalized)) {
        return existing.readyPromise
      } else {
        await this.stopEntry(existing)
      }
    }

    if (!(await isPortFree(parsedUrl.hosts, parsedUrl.port))) {
      throw new Error(`Preview port ${parsedUrl.port} is already in use`)
    }

    const prior = await this.readInternal(normalized.key)
    const startedAt = this.now()
    const executionId = this.makeExecutionId(normalized.key, startedAt)
    const { env: _env, ...persisted } = normalized
    const starting: PreviewRecord = {
      ...persisted,
      ...(normalized.env ? { envDigest: envDigest(normalized.env) } : {}),
      status: 'starting',
      executionId,
      startedAt,
      updatedAt: startedAt,
    }
    const expectedRevision = prior?.revision ?? null
    let snapshot = await this.core.writeRecord('records', storageKey(normalized.key), starting, { expectedRevision })
    const launchInput = { key: normalized.key, cwd: normalized.cwd, argv: [...normalized.argv], url: normalized.url, revision: normalized.revision }
    const execution: ExecutionRef = {
      id: executionId,
      previewInputHash: createHash('sha256').update(JSON.stringify({ ...launchInput, readiness: normalized.readiness, readinessPath: normalized.readinessPath, envDigest: normalized.env ? envDigest(normalized.env) : undefined })).digest('hex'),
      kind: 'other',
      status: 'started',
      ...(normalized.noteId === undefined ? {} : { noteId: normalized.noteId }),
      externalId: normalized.key,
      startedAt,
      input: launchInput,
    }
    if (normalized.audit !== false) try {
      await this.core.saveExecution(execution, { expectedRevision: null })
    } catch (error) {
      await this.recordFailure(normalized.key, executionId, snapshot, errorMessage(error), startedAt)
      throw error
    }

    if (this.closing || signal.aborted) {
      const error = new Error('Preview manager closed before the process was spawned.')
      await this.recordFailure(normalized.key, executionId, snapshot, error.message, startedAt)
      throw error
    }

    let process: PreviewProcess
    try {
      process = await this.native.spawn({
        argv: [...normalized.argv],
        cwd: normalized.cwd,
        stdio: {
          stdin: 'ignore',
          stdout: 'pipe',
          stderr: 'pipe',
        },
        graceMs: this.graceMs,
        ...(normalized.env ? { env: normalized.env } : {}),
      }, normalized.cwd, { confine: false })
    } catch (error) {
      await this.recordFailure(normalized.key, executionId, snapshot, errorMessage(error), startedAt)
      throw error
    }

    const entry: PreviewEntry = {
      input: normalized,
      executionId,
      process,
      done: Promise.resolve(),
      readyPromise: Promise.resolve(snapshot as PreviewSnapshot),
      ready: false,
      exited: false,
      stopRequested: false,
      snapshot: snapshot as PreviewSnapshot,
    }
    let stdout = '', stderr = '', partial = '';
    const raw = process;
    raw.stdout?.setEncoding('utf8'); raw.stderr?.setEncoding('utf8');
    const logPath = normalized.logPath
    if (logPath) {
      try { mkdirSync(dirname(logPath), { recursive: true }); appendFileSync(logPath, `\n--- ${new Date(startedAt).toISOString()} ${normalized.argv.join(' ')}\n`) } catch (error) { this.report(error, normalized.key) }
    }
    const persist = (text: string) => { if (logPath) try { appendFileSync(logPath, text) } catch { /* log files are diagnostic */ } }
    const output = (chunk: string | Buffer) => {
      const text = chunk.toString(); stdout = (stdout + text).slice(-LOG_LIMIT_BYTES); persist(text);
      partial += text; const lines = partial.split('\n'); partial = lines.pop()!.slice(-8192);
      for (const line of lines) {
        const progress = parsePreviewProgress(line, this.now(), entry.progress);
        if (progress && line !== entry.progressLine) {
          entry.progress = progress; entry.progressLine = line;
          this.core.dependencies.source(`preview:${normalized.key}`);
        }
      }
    };
    const errorOutput = (chunk: string | Buffer) => { const text = chunk.toString(); stderr = (stderr + text).slice(-LOG_LIMIT_BYTES); persist(text); };
    raw.stdout?.on('data', output); raw.stderr?.on('data', errorOutput);
    if (raw.stdout || raw.stderr) entry.process = {
      done: raw.done, terminate: () => raw.terminate(), waitForExit: raw.waitForExit?.bind(raw),
      collected: { stdout: { readFrom: () => ({ text: stdout }) }, stderr: { readFrom: () => ({ text: stderr }) } },
    };
    void raw.done.finally(() => { raw.stdout?.off('data', output); raw.stderr?.off('data', errorOutput); }).catch(() => {});
    const done = this.monitor(entry)
    entry.done = done
    this.entries.set(normalized.key, entry)
    if (this.closing || signal.aborted) {
      entry.failure = 'Preview manager closed before the process became ready.'
      await this.stopEntry(entry)
      throw new Error(entry.failure)
    }
    const readyPromise = this.finishStart(entry, snapshot as PreviewSnapshot, readinessUrl)
    entry.readyPromise = readyPromise
    return readyPromise
  }

  /** Observe durable status changes (ready, exit, failure) without polling. */
  watch(listener: (record: PreviewRecord) => void): () => void {
    this.watchers.add(listener)
    return () => { this.watchers.delete(listener) }
  }

  private emit(record: PreviewRecord | undefined): void {
    if (!record) return
    for (const listener of this.watchers) {
      try { listener(cloneRecord(record)) } catch (error) { this.report(error, record.key) }
    }
  }

  async get(key: string): Promise<PreviewSnapshot | undefined> {
    this.ensureOpen()
    await this.core.ready
    return this.readPublic(requireKey(key))
  }

  async list(): Promise<readonly PreviewSnapshot[]> {
    this.ensureOpen()
    await this.core.ready
    const rows = []
    for await (const row of this.core.scanRecords<PreviewRecord>('records', { prefix: PREVIEW_KEY_PREFIX })) rows.push(row)
    return [...rows]
      .sort((a, b) => a.value.key.localeCompare(b.value.key))
      .map((row) => this.toPublicSnapshot(row))
  }

  /** Stop the currently owned process. An unknown persisted instance cannot be claimed stopped. */
  async stop(key: string): Promise<PreviewSnapshot | undefined> {
    this.ensureOpen()
    await this.core.ready
    const normalizedKey = requireKey(key)
    this.starts.get(normalizedKey)?.controller.abort(new Error('Preview startup cancelled.'))
    const entry = this.entries.get(normalizedKey)
    if (entry) {
      await this.stopEntry(entry)
      return this.readPublic(normalizedKey)
    }
    return this.readPublic(normalizedKey)
  }

  /** Stop if live, then delete the durable record so stale/unknown rows can be pruned for good. */
  async remove(key: string): Promise<boolean> {
    this.ensureOpen()
    await this.core.ready
    const normalizedKey = requireKey(key)
    const pending = this.starts.get(normalizedKey)
    if (pending) await pending.promise.catch(() => undefined)
    const entry = this.entries.get(normalizedKey)
    if (entry) await this.stopEntry(entry)
    return this.core.deleteRecord('records', storageKey(normalizedKey))
  }

  /**
   * Reconcile durable records after a host restart.  Without a process handle,
   * `ready` and `starting` are facts that can no longer be asserted, so they
   * become `unknown`; their execution is marked ambiguous for inspection.
   */
  async restore(): Promise<readonly PreviewSnapshot[]> {
    this.ensureOpen()
    if (this.restorePromise) {
      await this.restorePromise
      return this.list()
    }
    this.restorePromise = this.reconcilePersisted()
    try {
      await this.restorePromise
    } finally {
      this.restorePromise = undefined
    }
    return this.list()
  }

  async close(): Promise<void> {
    if (this.closePromise) return this.closePromise
    this.closing = true
    this.closePromise = (async () => {
      for (const run of this.commands) run.controller.abort(new Error('宿主关闭'));
      await Promise.allSettled([...this.commands].map(run => run.promise));
      const pendingStarts = [...this.starts.values()].map((pending) => pending.promise.catch(() => undefined))
      const activeStops = [...this.entries.values()].map((entry) => this.stopEntry(entry))
      await Promise.allSettled([...pendingStarts, ...activeStops])
      while (this.entries.size > 0) {
        await Promise.allSettled([...this.entries.values()].map((entry) => this.stopEntry(entry)))
      }
      this.closed = true
    })()
    return this.closePromise
  }

  private async reconcilePersisted(): Promise<void> {
    for await (const row of this.core.scanRecords<PreviewRecord>('records', {
      prefix: PREVIEW_KEY_PREFIX, filters: [{ field: 'status', op: 'in', value: ['starting', 'ready', 'stopping'] }],
    })) {
      if (this.entries.has(row.value.key)) continue
      const now = this.now()
      let current: RecordSnapshot<PreviewRecord> | undefined
      try {
        current = await this.core.updateRecord<PreviewRecord>('records', row.key, (value) => {
          if (!value || value.executionId !== row.value.executionId) return value ?? row.value
          return {
            ...value,
            status: 'unknown',
            updatedAt: now,
            error: value.error ?? 'Preview process was not reattached after host restart.',
          }
        }, { expectedRevision: row.revision })
      } catch (error) {
        this.report(error, row.value.key)
        continue
      }
      const execution = await this.core.getExecutionMeta(row.value.executionId)
      if (execution && ['started', 'accepted', 'running', 'cancel-requested'].includes(execution.value.status)) {
        try {
          await this.core.updateExecution(execution.key, {
            status: 'ambiguous',
            error: 'The preview process may still exist, but this host no longer owns its handle.',
          }, { expectedRevision: execution.revision })
        } catch (error) {
          this.report(error, row.value.key)
        }
      }
      void current
    }
  }

  private async waitUntilReady(entry: PreviewEntry, readinessUrl: URL): Promise<void> {
    const deadline = Date.now() + (entry.input.readinessTimeoutMs ?? this.readinessTimeoutMs)
    let last = 'no response'
    while (Date.now() <= deadline) {
      if (entry.exited) throw new Error(entry.failure ?? 'Preview process exited before HTTP readiness.')
      const probe = entry.input.readiness === 'tcp' ? { ready: await probeTcp(readinessUrl, this.probeTimeoutMs), status: 'connection refused' } : await probeHttp(readinessUrl, this.probeTimeoutMs)
      if (probe.ready && !entry.exited) return
      last = probe.status
      if (entry.exited) throw new Error(entry.failure ?? 'Preview process exited before HTTP readiness.')
      await delay(Math.min(this.pollIntervalMs, Math.max(1, deadline - Date.now())))
    }
    throw new Error(`Preview did not become ready at ${readinessUrl.toString()} (last: ${last})`)
  }

  private async finishStart(
    entry: PreviewEntry,
    snapshot: PreviewSnapshot,
    readinessUrl: URL,
  ): Promise<PreviewSnapshot> {
    try {
      await this.waitUntilReady(entry, readinessUrl)
      const ready = await this.markReady(entry, snapshot)
      entry.snapshot = ready
      return this.toPublicSnapshot(ready)
    } catch (error) {
      entry.failure = errorMessage(error)
      await this.stopEntry(entry)
      const failed = await this.readPublic(entry.input.key)
      if (failed) throw Object.assign(new Error(entry.failure), { preview: failed })
      throw error
    }
  }

  private async markReady(entry: PreviewEntry, snapshot: PreviewSnapshot): Promise<PreviewSnapshot> {
    if (entry.exited) throw new Error(entry.failure ?? 'Preview process exited before readiness was persisted.')
    const now = this.now()
    const next = await this.core.updateRecord<PreviewRecord>('records', storageKey(entry.input.key), (current) => {
      if (!current || current.executionId !== entry.executionId || entry.exited) {
        throw new Error('Preview process exited before readiness was persisted.')
      }
      return { ...current, progress:this.toPublicSnapshot(snapshot).value.progress, status: 'ready', readyAt: now, updatedAt: now, error: undefined }
    }, { expectedRevision: snapshot.revision })
    entry.ready = true
    entry.snapshot = next
    this.emit(next.value)
    const execution = await this.core.getExecutionMeta(entry.executionId)
    if (execution) {
      await this.core.updateExecution(entry.executionId, {
        status: 'running',
        previewReady: true,
      }, { expectedRevision: execution.revision })
    }
    return next
  }

  private async stopEntry(entry: PreviewEntry): Promise<void> {
    if (!entry.stopRequested) {
      entry.stopRequested = true
      try {
        const current = await this.core.readRecord<PreviewRecord>('records', storageKey(entry.input.key))
        if (current && current.value.executionId === entry.executionId &&
          current.value.status !== 'stopped' && current.value.status !== 'failed') {
          const now = this.now()
          await this.core.updateRecord<PreviewRecord>('records', storageKey(entry.input.key), (value) => value && value.executionId === entry.executionId
            ? { ...value, status: 'stopping', updatedAt: now }
            : value!, { expectedRevision: current.revision })
        }
      } catch (error) {
        this.report(error, entry.input.key)
      }
      try {
        const execution = await this.core.getExecutionMeta(entry.executionId)
        if (execution && ['started', 'accepted', 'running'].includes(execution.value.status)) {
          await this.core.updateExecution(entry.executionId, { status: 'cancel-requested' }, { expectedRevision: execution.revision })
        }
      } catch (error) {
        this.report(error, entry.input.key)
      }
      try {
        await entry.process.terminate()
      } catch (error) {
        this.report(error, entry.input.key)
      }
    }
    if (entry.process.waitForExit) {
      await Promise.allSettled([entry.process.waitForExit(), entry.done])
    } else {
      await entry.done.catch(() => undefined)
    }
  }

  private async monitor(entry: PreviewEntry): Promise<void> {
    let outcome: { readonly exitCode: number | null; readonly signal: string | null } | undefined
    let failure: string | undefined
    try {
      outcome = await entry.process.done
    } catch (error) {
      failure = errorMessage(error)
    }
    entry.exited = true
    if (failure) entry.failure = entry.failure ?? failure
    const log = collectLog(entry.process)
    const now = this.now()
    const status: PreviewStatus = entry.failure
      ? 'failed'
      : entry.stopRequested
        ? 'stopped'
        : outcome?.exitCode === 0 && entry.ready
          ? 'stopped'
          : 'failed'
    const error = entry.failure ?? (status === 'failed'
      ? outcome ? `Preview exited with code ${String(outcome.exitCode)}${outcome.signal ? ` (${outcome.signal})` : ''}` : 'Preview process failed.'
      : undefined)
    try {
      const current = await this.core.readRecord<PreviewRecord>('records', storageKey(entry.input.key))
      if (current && current.value.executionId === entry.executionId) {
        const next = await this.core.updateRecord<PreviewRecord>('records', storageKey(entry.input.key), (value) => value && value.executionId === entry.executionId
          ? {
              ...value,
              status,
              updatedAt: now,
              stoppedAt: now,
              progress:this.toPublicSnapshot(current).value.progress,
              ...(outcome ? { exitCode: outcome.exitCode, signal: outcome.signal ?? undefined } : {}),
              ...(error === undefined ? {} : { error }),
              ...(log === undefined ? {} : { log }),
            }
          : value!, { expectedRevision: current.revision })
        entry.snapshot = next
        this.emit(next.value)
      }
      const execution = await this.core.getExecutionMeta(entry.executionId)
      if (execution && ['started', 'accepted', 'running', 'cancel-requested'].includes(execution.value.status)) {
        await this.core.updateExecution(entry.executionId, {
          status: status === 'stopped' && entry.stopRequested ? 'cancelled' : status === 'stopped' ? 'completed' : 'failed',
          finishedAt: now,
          ...(error === undefined ? {} : { error }),
          ...(outcome === undefined ? {} : { result: { exitCode: outcome.exitCode, signal: outcome.signal, log: log ?? '' } }),
        }, { expectedRevision: execution.revision })
      }
    } catch (error) {
      this.report(error, entry.input.key)
    } finally {
      if (this.entries.get(entry.input.key) === entry) this.entries.delete(entry.input.key)
    }
  }

  private async recordFailure(
    key: string,
    executionId: string,
    snapshot: RecordSnapshot<PreviewRecord>,
    error: string,
    atMs: number,
  ): Promise<void> {
    try {
      await this.core.updateRecord<PreviewRecord>('records', storageKey(key), (value) => value && value.executionId === executionId
        ? { ...value, status: 'failed', updatedAt: atMs, stoppedAt: atMs, error }
        : value!, { expectedRevision: snapshot.revision })
      const execution = await this.core.getExecutionMeta(executionId)
      if (execution) await this.core.updateExecution(executionId, { status: 'failed', error, finishedAt: atMs }, { expectedRevision: execution.revision })
    } catch (cause) {
      this.report(cause, key)
    }
  }

  private async readInternal(key: string): Promise<RecordSnapshot<PreviewRecord> | undefined> {
    return this.core.readRecord<PreviewRecord>('records', storageKey(key))
  }

  private async readPublic(key: string): Promise<PreviewSnapshot | undefined> {
    const row = await this.readInternal(key)
    return row ? this.toPublicSnapshot(row) : undefined
  }

  private toPublicSnapshot(row: RecordSnapshot<PreviewRecord>): PreviewSnapshot {
    this.core.dependencies.read(dependencyKey('source', `preview:${row.value.key}`));
    const entry=this.entries.get(row.value.key)
    if(entry?.executionId===row.value.executionId){
      if(entry.progress)return {...row,key:row.value.key,value:{...cloneRecord(row.value),progress:entry.progress}}
    }
    return { ...row, key: row.value.key, value: cloneRecord(row.value) }
  }

  private makeExecutionId(key: string, atMs: number): string {
    return `${PREVIEW_KEY_PREFIX}${key}:${Math.trunc(atMs).toString(36)}:${Math.random().toString(36).slice(2, 10)}`
  }

  private ensureOpen(): void {
    if (this.closed || this.closing) throw new Error('PreviewManager is closed')
  }

  private report(error: unknown, key?: string): void {
    if (this.onError) {
      try { this.onError(error, key) } catch { /* observer failures do not affect lifecycle persistence */ }
    }
  }
}

/** The core helper intentionally remains private; this namespace prevents user record collisions. */
function storageKey(key: string): string {
  return `${PREVIEW_KEY_PREFIX}${key}`
}

function requireKey(value: string): string {
  if (typeof value !== 'string' || value.length === 0) throw new TypeError('Preview key must be a non-empty string')
  return value
}

function normalizeInput(input: PreviewStartInput): PreviewStartInput {
  const key = requireKey(input.key)
  if (typeof input.cwd !== 'string' || input.cwd.length === 0) throw new TypeError('Preview cwd must be a non-empty string')
  if (!Array.isArray(input.argv) || input.argv.length === 0 || input.argv.some((value) => typeof value !== 'string' || value.length === 0)) {
    throw new TypeError('Preview argv must contain a command and non-empty arguments')
  }
  if (typeof input.revision !== 'string' || input.revision.length === 0) throw new TypeError('Preview revision must be a non-empty string')
  if (input.readinessTimeoutMs !== undefined) {
    if (!Number.isFinite(input.readinessTimeoutMs) || input.readinessTimeoutMs <= 0) {
      throw new TypeError('Preview readinessTimeoutMs must be a positive number')
    }
  }
  return {
    key,
    ...(input.noteId === undefined ? {} : { noteId: input.noteId }),
    cwd: input.cwd,
    argv: [...input.argv],
    url: input.url,
    revision: input.revision,
    ...(input.readinessPath === undefined ? {} : { readinessPath: input.readinessPath }),
    ...(input.readinessTimeoutMs === undefined ? {} : { readinessTimeoutMs: input.readinessTimeoutMs }),
    ...(input.env === undefined ? {} : { env: { ...input.env } }),
    ...(input.readiness === undefined ? {} : { readiness: input.readiness }),
    ...(input.logPath === undefined ? {} : { logPath: input.logPath }),
    ...(input.audit === undefined ? {} : { audit: input.audit }),
  }
}

function envDigest(env: Readonly<Record<string, string>>): string {
  return createHash('sha256').update(JSON.stringify(Object.entries(env).sort(([a], [b]) => a.localeCompare(b)))).digest('hex').slice(0, 16)
}

function parseLocalUrl(raw: string): ParsedLocalUrl {
  let value: URL
  try { value = new URL(raw) } catch { throw new TypeError('Preview URL must be an absolute localhost URL') }
  if (value.protocol !== 'http:' && value.protocol !== 'https:') throw new TypeError('Preview URL must use HTTP or HTTPS')
  const hostname = value.hostname.replace(/^\[|\]$/g, '')
  if (!['localhost', '127.0.0.1', '::1'].includes(hostname)) throw new TypeError('Preview URL must target localhost')
  if (value.username || value.password) throw new TypeError('Preview URL must not include credentials')
  const port = Number(value.port || (value.protocol === 'http:' ? 80 : 443))
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new TypeError('Preview URL has an invalid local port')
  return {
    value,
    hosts: hostname === 'localhost' ? ['127.0.0.1', '::1'] : [hostname],
    port,
  }
}

function readinessUrlFor(base: URL, path: string | undefined): URL {
  if (path === undefined) return new URL(base.toString())
  if (!path.startsWith('/')) throw new TypeError('Preview readinessPath must start with /')
  const value = new URL(path, base)
  if (value.hostname !== base.hostname || value.port !== base.port || value.protocol !== base.protocol) {
    throw new TypeError('Preview readinessPath must remain on the preview URL')
  }
  return value
}

function sameLaunch(a: PreviewStartInput, b: PreviewStartInput): boolean {
  return a.key === b.key && a.cwd === b.cwd && a.revision === b.revision && a.readiness === b.readiness &&
    (a.env ? envDigest(a.env) : '') === (b.env ? envDigest(b.env) : '') &&
    a.url === b.url && a.readinessPath === b.readinessPath && a.readinessTimeoutMs === b.readinessTimeoutMs &&
    a.argv.length === b.argv.length && a.argv.every((value, index) => value === b.argv[index])
}

async function isPortFree(hosts: readonly string[], port: number): Promise<boolean> {
  for (const host of hosts) {
    if (!(await isHostPortFree(host, port))) return false
  }
  return true
}

async function isHostPortFree(host: string, port: number): Promise<boolean> {
  const server = createServer()
  return new Promise<boolean>((resolve, reject) => {
    let settled = false
    const finish = (value: boolean, error?: unknown) => {
      if (settled) return
      settled = true
      if (error) reject(error)
      else resolve(value)
    }
    server.once('error', (error: unknown) => {
      const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined
      if (code === 'EADDRINUSE') finish(false)
      else if (code === 'EADDRNOTAVAIL') finish(true)
      else finish(false, error)
    })
    server.listen({ host, port }, () => {
      server.close((error: unknown) => finish(true, error))
    })
  })
}

/** A browser-like page request: dev servers with history fallback only answer those with HTML. */
async function probeHttp(url: URL, timeoutMs: number): Promise<{ ready: boolean; status: string }> {
  return new Promise((resolve) => {
    const request = (url.protocol === 'https:' ? httpsRequest : httpRequest)(url, {
      method: 'GET',
      headers: { connection: 'close', accept: 'text/html,application/xhtml+xml,*/*;q=0.8' },
    }, (response: { readonly statusCode?: number; resume(): void; once(event: string, listener: () => void): unknown }) => {
      const code = response.statusCode ?? 0
      response.resume()
      response.once('end', () => resolve({ ready: code >= 200 && code < 300, status: `HTTP ${code}` }))
      response.once('error', () => resolve({ ready: false, status: `HTTP ${code}` }))
    })
    const timer = setTimeout(() => {
      request.destroy()
      resolve({ ready: false, status: `no response within ${timeoutMs}ms` })
    }, timeoutMs)
    request.once('error', (error: unknown) => {
      clearTimeout(timer)
      resolve({ ready: false, status: (error as { code?: string })?.code ?? 'connection error' })
    })
    request.once('close', () => clearTimeout(timer))
    request.end()
  })
}

async function probeTcp(url: URL, timeoutMs: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const socket = createConnection({ host: url.hostname.replace(/^\[|\]$/g, ''), port: Number(url.port || (url.protocol === 'https:' ? 443 : 80)) })
    const finish = (ready: boolean) => { socket.destroy(); resolve(ready) }
    socket.setTimeout(timeoutMs, () => finish(false))
    socket.once('connect', () => finish(true))
    socket.once('error', () => finish(false))
  })
}

/** Check a registered loopback listener without requesting an application page. */
export function probeLocalPreviewPort(raw: string, timeoutMs: number): Promise<boolean | undefined> {
  let url: URL
  try { url = parseLocalUrl(raw).value } catch { return Promise.resolve(undefined) }
  return probeTcp(url, timeoutMs)
}

function collectLog(process: PreviewProcess): string | undefined {
  const stdout = process.collected?.stdout?.readFrom(0).text ?? ''
  const stderr = process.collected?.stderr?.readFrom(0).text ?? ''
  const parts = [stdout && `stdout:\n${stdout}`, stderr && `stderr:\n${stderr}`].filter(Boolean)
  return parts.length === 0 ? undefined : parts.join('\n')
}

function cloneRecord(record: PreviewRecord): PreviewRecord {
  return JSON.parse(JSON.stringify(record)) as PreviewRecord
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

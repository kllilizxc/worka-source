import {spawn} from 'node:child_process';
import {existsSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {PreviewManager, type PreviewNative, type PreviewStore} from '../preview';
import type {RecordSnapshot, RecordWriteOptions} from '../core/types';
import {PreviewEngine} from './engine';

export {PreviewEngine, serviceKey} from './engine';
export {asFailure, redact} from './failure';
export {allocatePorts, releasePorts} from './ports';
export type {CandidateSource, ResolvedPlan} from './engine';

/** A single owner writes these process facts; registration lives with the caller. */
function recordStore(directory: string): PreviewStore {
  mkdirSync(directory, {recursive: true, mode: 0o700});
  const file = (table: string, key: string) => join(directory, Buffer.from(JSON.stringify([table, key])).toString('base64url') + '.json');
  const read = <T>(table: string, key: string): RecordSnapshot<T> | undefined => {
    const path = file(table, key);
    return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : undefined;
  };
  const write = <T>(table: string, key: string, value: T, options: RecordWriteOptions = {}): RecordSnapshot<T> => {
    const prior = read<T>(table, key);
    if (options.expectedRevision !== undefined && options.expectedRevision !== (prior?.revision ?? null)) throw Error('Preview record revision conflict');
    const now = Date.now();
    const row = {table, key, value, revision: randomUUID(), createdAt: prior?.createdAt ?? now, updatedAt: now};
    const path = file(table, key), temporary = path + '.' + randomUUID() + '.tmp';
    writeFileSync(temporary, JSON.stringify(row), {mode: 0o600});
    renameSync(temporary, path);
    return row;
  };
  return {
    ready: Promise.resolve(), dependencies: {read() {}, source() {}},
    async readRecord<T>(table: string, key: string) {return read<T>(table, key);},
    async writeRecord<T>(table: string, key: string, value: T, options: RecordWriteOptions = {}) {return write(table, key, value, options);},
    async updateRecord<T>(table: string, key: string, update: (value: T | undefined, row: RecordSnapshot<T> | undefined) => T | Promise<T>, options: RecordWriteOptions = {}) {
      const prior = read<T>(table, key);
      const value = await update(prior?.value, prior);
      return write(table, key, value, {...options, expectedRevision: 'expectedRevision' in options ? options.expectedRevision : prior?.revision ?? null});
    },
    async deleteRecord(table, key, options = {}) {
      const prior = read(table, key);
      if (options.expectedRevision !== undefined && options.expectedRevision !== (prior?.revision ?? null)) throw Error('Preview record revision conflict');
      if (!prior) return false;
      unlinkSync(file(table, key)); return true;
    },
    async *scanRecords<T>(table: string, query: Parameters<PreviewStore['scanRecords']>[1] = {}) {
      for (const name of readdirSync(directory).filter(name => name.endsWith('.json')).sort()) {
        const row: RecordSnapshot<T> = JSON.parse(readFileSync(join(directory, name), 'utf8'));
        if (row.table !== table || (query.prefix && !row.key.startsWith(query.prefix))) continue;
        if (query.filters?.some(filter => filter.op === 'in' && !(filter.value as unknown[]).includes((row.value as Record<string, unknown>)[filter.field]))) continue;
        yield row;
      }
    },
    async getExecutionMeta() {return undefined;},
    async saveExecution() {throw Error('Standalone preview services use audit:false');},
    async updateExecution() {throw Error('Standalone preview services have no host execution history');},
  };
}

const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/** Node owns process groups here; a Worka host continues using its DSH adapter. */
export function nodePreviewNative(environment: NodeJS.ProcessEnv = {}): PreviewNative {
  return {spawn(spec) {
    // Engine commands include inherited variables. Preserve the portable host's
    // tool paths while still honoring a project's explicit environment changes.
    const overrides = Object.fromEntries(Object.entries(spec.env ?? {}).filter(([key, value]) => value !== process.env[key]));
    const child = spawn(spec.argv[0]!, spec.argv.slice(1), {cwd: spec.cwd, env: {NODE_USE_SYSTEM_CA: '1', ...process.env, ...environment, ...overrides},
      detached: process.platform !== 'win32', stdio: [spec.stdio.stdin === 'ignore' ? 'ignore' : 'pipe', 'pipe', 'pipe']});
    const done = new Promise<{exitCode: number | null; signal: string | null}>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (exitCode, signal) => resolve({exitCode, signal}));
    });
    const alive = () => {
      if (!child.pid) return false;
      try {process.kill(process.platform === 'win32' ? child.pid : -child.pid, 0); return true;}
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
          try {process.kill(child.pid, 0); return true;} catch {return false;}
        }
        return true;
      }
    };
    const waitForExit = async () => {
      const until = Date.now() + 5000;
      while (alive() && Date.now() < until) await pause(25);
      return !alive();
    };
    let terminating: Promise<void> | undefined;
    return {stdin: child.stdin ?? undefined, stdout: child.stdout ?? undefined, stderr: child.stderr ?? undefined, done, waitForExit,
      terminate() {return terminating ??= (async () => {
        if (!child.pid || !alive()) return;
        if (process.platform === 'win32') {
          await new Promise<void>((resolve, reject) => {const stop = spawn('taskkill', ['/pid', String(child.pid), '/t', '/f']); stop.once('error', reject); stop.once('exit', code => code ? reject(Error('Unable to stop preview process tree')) : resolve());});
        } else {
          const kill = (signal: NodeJS.Signals) => {try {process.kill(-child.pid!, signal);} catch {try {process.kill(child.pid!, signal);} catch (error) {if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;}}};
          kill('SIGTERM');
          const until = Date.now() + spec.graceMs;
          while (alive() && Date.now() < until) await pause(25);
          if (alive()) kill('SIGKILL');
        }
        if (!await waitForExit()) throw Error('Preview process group did not exit');
      })();},
    };
  }};
}

/** Portable host seam: the exact same engine and process manager as Worka. */
export function createStandalonePreviewRuntime(options: {dataRoot: string; runner?: string; registryDir?: string; env?: NodeJS.ProcessEnv; onError?: (error: unknown, key?: string) => void}) {
  const manager = new PreviewManager({core: recordStore(join(options.dataRoot, 'process-records')), native: nodePreviewNative(options.env), onError: options.onError});
  const engine = new PreviewEngine({manager, dataRoot: options.dataRoot, registryDir: options.registryDir, runner: options.runner});
  return {manager, engine};
}

import { lstat, mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

export type UpdateStage = 'accepted' | 'download-started' | 'download-complete' | 'cached-selected'
  | 'download-ready' | 'fallback' | 'fallback-download-started' | 'fallback-download-finished'
  | 'paused' | 'resumed' | 'host-busy' | 'host-idle' | 'host-stopped' | 'space-checked'
  | 'snapshot-ready' | 'files-staged' | 'install-started' | 'files-switched' | 'registered'
  | 'candidate-started' | 'startup-verified' | 'committed' | 'business-released'
  | 'cleanup-started' | 'cleanup-finished' | 'cleanup-pending' | 'failed'
  | 'rollback-started' | 'rollback-finished';
export type UpdateDetails = Record<string, string | number | boolean | undefined>;
export interface UpdateRoundEvent {
  format: 1;
  roundId: string;
  stage: UpdateStage;
  at: number;
  details?: UpdateDetails;
}
export interface UpdateCommit { format: 1; roundId: string; version: string; edition: 'internal' | 'external'; at?: number; releasedAt?: number }
const roundPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

function roundPath(root: string, roundId: string, suffix: string) {
  if (!roundPattern.test(roundId)) throw new Error('Invalid App update round');
  return resolve(root, 'update-rounds', roundId + suffix);
}

/** Persist the directory entry as well as its file on filesystems that support it. */
async function syncDirectory(directory: string) {
  try { const handle = await open(directory, 'r'); try { await handle.sync(); } finally { await handle.close(); } }
  catch (error) {
    if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EINVAL', 'ENOTSUP', 'EISDIR', 'EBADF'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
  }
}

export async function readUpdateCommit(root: string, roundId: string): Promise<UpdateCommit | undefined> {
  const file = roundPath(root, roundId, '.commit.json');
  let bytes: string;
  try {
    const directory = await lstat(resolve(root, 'update-rounds'));
    if (!directory.isDirectory() || directory.isSymbolicLink()) throw new Error('Invalid App update receipt directory');
    const info = await lstat(file);
    if (!info.isFile() || info.isSymbolicLink() || info.size > 4096) throw new Error('Invalid App update commit');
    bytes = await readFile(file, 'utf8');
  } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
  const value = JSON.parse(bytes) as UpdateCommit;
  if (value?.format !== 1 || value.roundId !== roundId || !/^\d+\.\d+\.\d+$/.test(value.version)
    || !['internal', 'external'].includes(value.edition)
    || value.at !== undefined && (!Number.isFinite(value.at) || value.at < 0)
    || value.releasedAt !== undefined && (!Number.isFinite(value.releasedAt) || value.releasedAt < 0)) throw new Error('Invalid App update commit');
  return value;
}

/** The only durable success decision. Call after startup.verify, before releasing business writes. */
export async function commitUpdateRound(root: string, roundId: string, identity: Pick<UpdateCommit, 'version' | 'edition'>) {
  if (!/^\d+\.\d+\.\d+$/.test(identity.version) || !['internal', 'external'].includes(identity.edition)) throw new Error('Invalid App update identity');
  const file = roundPath(root, roundId, '.commit.json'), directory = resolve(root, 'update-rounds');
  const previous = await readUpdateCommit(root, roundId);
  if (previous) {
    if (previous.version !== identity.version || previous.edition !== identity.edition) throw new Error('App update already committed another target');
    return previous;
  }
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const info = await lstat(directory);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Invalid App update receipt directory');
  const temporary = file + '.' + randomUUID() + '.tmp';
  const receipt: UpdateCommit = { format: 1, roundId, ...identity, at: Date.now() };
  try {
    const handle = await open(temporary, 'wx', 0o600);
    try { await handle.writeFile(JSON.stringify(receipt)); await handle.sync(); } finally { await handle.close(); }
    await rename(temporary, file);
    await syncDirectory(directory);
  } finally { await rm(temporary, { force: true }); }
  return receipt;
}

/** A release acknowledgement adds no new commit decision; an interrupted write retains the original commit. */
export async function markUpdateBusinessReleased(root: string, roundId: string) {
  const receipt = await readUpdateCommit(root, roundId);
  if (!receipt) throw new Error('App update has not committed');
  if (receipt.releasedAt !== undefined) return receipt.releasedAt;
  if (process.platform === 'win32') {
    const launcher = process.env.WORKA_DESKTOP_RUNTIME
      ? resolve(process.env.WORKA_DESKTOP_RUNTIME, '../..', 'Worka.exe')
      : /^Worka-runtime\.exe$/i.test(basename(process.execPath)) ? resolve(dirname(process.execPath), 'Worka.exe') : undefined;
    if (launcher && existsSync(launcher)) {
      // Replacing this file must preserve the native WRITE_THROUGH guarantee
      // of the original commit, even though releasedAt is only a cleanup ack.
      await promisify(execFile)(launcher, ['--worka-release', resolve(root), roundId], { windowsHide: true, timeout: 30_000 });
      const updated = await readUpdateCommit(root, roundId);
      if (updated?.releasedAt === undefined || updated.version !== receipt.version || updated.edition !== receipt.edition)
        throw new Error('App business release was not recorded');
      return updated.releasedAt;
    }
  }
  const releasedAt = Date.now(), file = roundPath(root, roundId, '.commit.json');
  const temporary = file + '.' + randomUUID() + '.tmp';
  try {
    const handle = await open(temporary, 'wx', 0o600);
    try { await handle.writeFile(JSON.stringify({ ...receipt, releasedAt })); await handle.sync(); } finally { await handle.close(); }
    await rename(temporary, file);
    await syncDirectory(resolve(root, 'update-rounds'));
  } finally { await rm(temporary, { force: true }); }
  return releasedAt;
}

/** Append-only, cross-process timing. It never decides whether recovery commits or rolls back. */
export class UpdateRound {
  private tail: Promise<void> = Promise.resolve();
  constructor(readonly root: string, readonly roundId: string) { roundPath(root, roundId, '.jsonl'); }
  mark(stage: UpdateStage, details?: UpdateDetails, at = Date.now()): Promise<void> {
    if (!Number.isFinite(at) || at < 0 || !/^[a-z][a-z-]{0,63}$/.test(stage)) throw new Error('Invalid App update timing');
    // Only bounded diagnostic facts; no paths, URLs, credentials or exception text.
    const safe: UpdateDetails = {};
    for (const [name, value] of Object.entries(details ?? {})) {
      if (!/^[A-Za-z][A-Za-z0-9]{0,39}$/.test(name)) continue;
      if (typeof value === 'boolean' || typeof value === 'number' && Number.isFinite(value)
        || typeof value === 'string' && value.length <= 160 && !/[\r\n]/.test(value)) safe[name] = value;
    }
    const event: UpdateRoundEvent = { format: 1, roundId: this.roundId, stage, at, ...(Object.keys(safe).length ? { details: safe } : {}) };
    this.tail = this.tail.catch(() => {}).then(async () => {
      const directory = resolve(this.root, 'update-rounds');
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const info = await lstat(directory);
      if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Invalid App update timing directory');
      const handle = await open(roundPath(this.root, this.roundId, '.jsonl'), 'a', 0o600);
      try { await handle.writeFile(JSON.stringify(event) + '\n'); await handle.sync(); } finally { await handle.close(); }
    });
    return this.tail;
  }
  begin(details: { fromVersion: string; targetVersion: string; edition: string; method: string }) {
    return this.mark('accepted', { ...details, platform: process.platform, arch: process.arch });
  }
}

/** Keep the first local boundary across retries/fallback; success ends only after business release. */
export function summarizeUpdateRound(events: UpdateRoundEvent[]) {
  const ordered = [...events].sort((a, b) => a.at - b.at);
  const start = ordered.find(event => event.stage === 'download-complete' || event.stage === 'cached-selected');
  const committed = ordered.find(event => event.stage === 'committed');
  const released = ordered.find(event => event.stage === 'business-released' && committed && event.at >= committed.at);
  const failed = ordered.find(event => event.stage === 'failed' || event.stage === 'rollback-started');
  let waitStart: number | undefined, busyWaitMs = 0, downloadStart: number | undefined, fallbackDownloadMs = 0;
  for (const event of ordered) {
    if (event.stage === 'host-busy' && waitStart === undefined) waitStart = event.at;
    if (event.stage === 'host-idle' && waitStart !== undefined) { busyWaitMs += event.at - waitStart; waitStart = undefined; }
    if (event.stage === 'fallback-download-started' && downloadStart === undefined) downloadStart = event.at;
    if (event.stage === 'fallback-download-finished' && downloadStart !== undefined) { fallbackDownloadMs += event.at - downloadStart; downloadStart = undefined; }
  }
  const elapsedMs = start && released ? released.at - start.at : undefined;
  return { result: released ? 'succeeded' : failed ? 'failed' : 'incomplete', elapsedMs,
    withinBudget: elapsedMs === undefined ? undefined : elapsedMs <= 30_000, busyWaitMs, fallbackDownloadMs,
    fallbackCount: ordered.filter(event => event.stage === 'fallback').length,
    stages: ordered.map(event => ({ stage: event.stage, at: event.at, ...(start ? { elapsedMs: event.at - start.at } : {}) })) };
}

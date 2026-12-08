import { afterEach, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cleanupCommittedCustomAppUpdates, recoverCustomAppUpdate } from '../src/custom-app-recovery';
import { commitUpdateRound, markUpdateBusinessReleased, readUpdateCommit } from '../src/update-round';

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
const recoveryTest = test.skipIf(process.platform === 'win32');
const first = '12345678-1234-1234-1234-123456789abc';
const second = '12345678-1234-1234-1234-123456789abd';

async function fixture(mode: 'app' | 'runtime' = 'app', currentVersion = '1.0.0') {
  const base = await mkdtemp(join(tmpdir(), 'worka-recovery-state-')); roots.push(base);
  const target = join(base, 'Worka.app'), staging = await mkdtemp(join(base, '.worka-update-'));
  const root = join(base, 'data'), journal = join(root, 'worka-maintenance.json');
  const runtime = join(target, 'Contents/Resources/runtime');
  const candidate = mode === 'runtime' ? target : join(staging, 'Worka.app');
  await mkdir(runtime, { recursive: true }); await mkdir(root);
  await writeFile(join(runtime, 'release.json'), JSON.stringify({ version: currentVersion, edition: 'external' }));
  if (mode === 'app') {
    await mkdir(join(candidate, 'Contents/Resources/runtime'), { recursive: true });
    await writeFile(join(candidate, 'Contents/Resources/runtime/release.json'), JSON.stringify({ version: '1.2.0', edition: 'external' }));
  }
  // This process fixture deliberately rejects every swap command. These tests
  // exercise terminal-state decisions; native locking/exchange has separate tests.
  const swap = join(staging, 'app-update-swap');
  await writeFile(swap, '#!/bin/sh\nprintf "READY\\n"\nwhile IFS= read -r command; do\n  case "$command" in\n    A) printf "OK\\n" ;;\n    Q) exit 0 ;;\n    *) printf "ERROR\\n"; exit 2 ;;\n  esac\ndone\n', { mode: 0o755 });
  const transaction = { target, candidate, backup: candidate, swap, journal, pid: 2147483647, version: '1.2.0', edition: 'external', root, roundId: first,
    ...(mode === 'runtime' ? { mode, previousVersion: null } : {}) };
  await writeFile(join(staging, 'transaction.json'), JSON.stringify(transaction));
  const state = (value: Record<string, unknown>) => writeFile(join(staging, 'state.json'), JSON.stringify(value));
  const maintenance = (id = first, version = '1.2.0') => writeFile(journal, JSON.stringify({ kind: 'app', commitFormat: 1, roundId: id,
    started: true, failed: true, plan: { version, edition: 'external' } }));
  const committed = async (id: string, version: string) => {
    await commitUpdateRound(root, id, { version, edition: 'external' });
    await markUpdateBusinessReleased(root, id);
  };
  return { target, root, journal, runtime, candidate, staging, state, maintenance, committed,
    recover: () => recoverCustomAppUpdate(target, root), cleanup: () => cleanupCommittedCustomAppUpdates(target, root) };
}

recoveryTest('an older committed staging tree cannot block a later committed app restart', async () => {
  const f = await fixture('app', '1.3.0');
  await f.state({ state: 'cleanup-pending' });
  await f.committed(first, '1.2.0'); await f.committed(second, '1.3.0');
  // Include the crash after B's commit but before its maintenance cleanup.
  await f.maintenance(second, '1.3.0');
  expect(await f.recover()).toBe(false);
  expect(await Bun.file(join(f.staging, 'transaction.json')).exists()).toBe(true);
  await rm(f.journal);
  expect(await f.recover()).toBe(false);
  await f.cleanup();
  expect(await Bun.file(join(f.staging, 'transaction.json')).exists()).toBe(false);
  expect(await f.recover()).toBe(false);
  expect(JSON.parse(await readFile(join(f.runtime, 'release.json'), 'utf8')).version).toBe('1.3.0');
});

for (const mode of ['app', 'runtime'] as const) recoveryTest(`${mode}: restored round survives data recovery and a second restart`, async () => {
  const f = await fixture(mode);
  await f.state({ state: 'restored' }); await f.maintenance();
  expect(await f.recover()).toBe(false);
  expect(JSON.parse(await readFile(join(f.staging, 'state.json'), 'utf8'))).toMatchObject({ state: 'restored', restoredVersion: '1.0.0' });
  await f.cleanup(); // The data recovery journal still owns the saved material.
  expect(await Bun.file(join(f.staging, 'transaction.json')).exists()).toBe(true);
  await rm(f.journal);
  expect(await f.recover()).toBe(false);
  // Interrupted cleanup may already have removed the failed full candidate.
  if (mode === 'app') await rm(f.candidate, { recursive: true });
  expect(await f.recover()).toBe(false);
  expect(await readUpdateCommit(f.root, first)).toBeUndefined();
  await f.cleanup();
  expect(await f.recover()).toBe(false);
  expect(await Bun.file(join(f.staging, 'transaction.json')).exists()).toBe(false);
});

recoveryTest('an interrupted helper before swapping records restoration before the data journal can disappear', async () => {
  const f = await fixture(); await f.state({ state: 'waiting' }); await f.maintenance();
  expect(await f.recover()).toBe(false);
  expect(JSON.parse(await readFile(join(f.staging, 'state.json'), 'utf8')).state).toBe('restored');
  await rm(f.journal);
  expect(await f.recover()).toBe(false);
});

recoveryTest('the current journal cannot be superseded by an unrelated success receipt', async () => {
  const f = await fixture('app', '1.3.0');
  await f.state({ state: 'cleanup-pending' }); await f.committed(first, '1.2.0'); await f.committed(second, '1.3.0');
  await f.maintenance(first, '1.2.0');
  await expect(f.recover()).rejects.toThrow('已提交的更新与当前 App 不一致');
  expect(await Bun.file(join(f.staging, 'transaction.json')).exists()).toBe(true);
});

recoveryTest('a newer app without its own durable commit does not supersede a pending cleanup owner', async () => {
  const f = await fixture('app', '1.3.0');
  await f.state({ state: 'cleanup-pending' }); await f.committed(first, '1.2.0');
  await expect(f.recover()).rejects.toThrow('已提交的更新与当前 App 不一致');
});

for (const state of ['starting-candidate', 'restored']) recoveryTest(`${state}: a missing journal alone cannot accept an uncommitted candidate`, async () => {
  const f = await fixture('app', '1.2.0'); await f.state({ state });
  await expect(f.recover()).rejects.toThrow('更新提交记录缺失');
  expect(await Bun.file(join(f.staging, 'transaction.json')).exists()).toBe(true);
});

recoveryTest('a completed retry of the same version retires an earlier restored attempt', async () => {
  const f = await fixture('app', '1.2.0');
  await f.state({ state: 'restored', restoredVersion: '1.0.0' }); await f.committed(second, '1.2.0');
  expect(await f.recover()).toBe(false);
  await f.cleanup();
  expect(await Bun.file(join(f.staging, 'transaction.json')).exists()).toBe(false);
  expect(await readUpdateCommit(f.root, first)).toBeUndefined();
});

recoveryTest('a timing-file failure cannot prevent safe background staging cleanup', async () => {
  const f = await fixture('app', '1.2.0');
  await f.state({ state: 'cleanup-pending' }); await f.committed(first, '1.2.0');
  await mkdir(join(f.root, 'update-rounds', first + '.jsonl'));
  await f.cleanup();
  expect(await Bun.file(join(f.staging, 'transaction.json')).exists()).toBe(false);
  expect((await readUpdateCommit(f.root, first))?.version).toBe('1.2.0');
});

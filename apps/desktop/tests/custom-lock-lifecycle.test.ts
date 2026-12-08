import { afterAll, beforeAll, expect, test } from 'bun:test';
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createInterface } from 'node:readline';

let directory: string, binary: string;
const live = new Set<ChildProcessWithoutNullStreams>();
beforeAll(async () => {
  if (process.platform !== 'darwin') return;
  directory = await mkdtemp(join(tmpdir(), 'worka-lock-process-test-'));
  binary = join(directory, 'app-update-swap');
  const compiler = spawnSync('/usr/bin/clang', ['-DWORKA_TESTING', '-DWORKA_TEST_GATE="/private"', '-DWORKA_TEST_LIFE="/private/var"', '-O2', '-Wall', '-Werror', resolve(import.meta.dir, '../src/app-update-swap.c'), '-o', binary], { encoding: 'utf8' });
  expect(compiler.status).toBe(0);
});
afterAll(async () => {
  for (const process of live) process.kill('SIGKILL');
  if (directory) await rm(directory, { recursive: true, force: true });
});

type Guard = { process: ChildProcessWithoutNullStreams; next(): Promise<string>; send(command: string): Promise<void>; close(): Promise<number | null> };
function guard(mode: 'SH' | 'EX' | 'CANDIDATE', target?: string, candidate?: string, root?: string): Guard {
 const args = mode === 'EX' ? [mode, target!, candidate!] : [mode];
 const process = spawn(binary, args, { stdio: 'pipe', env: { ...globalThis.process.env, ...(root ? {WORKA_DESKTOP_DATA_DIR:root} : {}) } });
 live.add(process);
 const lines = createInterface({ input: process.stdout }), queue: string[] = [];
 let waiter: ((line: string) => void) | undefined, ended = false;
 lines.on('line', line => { if (waiter) { const resolve = waiter; waiter = undefined; resolve(line); } else queue.push(line); });
 const exited = new Promise<number | null>((resolve, reject) => {
  process.once('error', reject); process.once('close', code => { ended = true; live.delete(process); if (waiter) { const finish=waiter; waiter=undefined; finish('EXIT'); } resolve(code); });
 });
 process.stdin.on('error', () => {});
 return {
  process,
  next() { return new Promise((resolve, reject) => { if (queue.length) return resolve(queue.shift()!); if (ended) return resolve('EXIT'); const timer=setTimeout(() => {waiter=undefined;reject(new Error('Timed out waiting for guard'));},5000); waiter=line=>{clearTimeout(timer);resolve(line);}; }); },
  async send(command) { await new Promise<void>((resolve, reject) => process.stdin.write(command + '\n', error => error ? reject(error) : resolve())); },
  async close() { if (!ended && !process.stdin.writableEnded) process.stdin.end('Q\n'); return exited; },
 };
}

test('independent clients with different data roots share locks, excluding updates', async () => {
 if(process.platform!=='darwin') return;
 const target=join(directory,'Worka.app'), candidate=join(directory,'candidate.app');
 await mkdir(target);await mkdir(candidate);
 const first=guard('SH',undefined,undefined,join(directory,'user-a'));
 const second=guard('SH',undefined,undefined,join(directory,'user-b'));
 expect(await first.next()).toBe('READY');expect(await second.next()).toBe('READY');
 const update=guard('EX',target,candidate,join(directory,'user-a'));
 expect(await update.next()).toBe('READY');await update.send('A');expect(await update.next()).toBe('BUSY');
 const third=guard('SH',undefined,undefined,join(directory,'user-c'));expect(await third.next()).toBe('BUSY');await third.close();
 expect(await first.close()).toBe(0);
 await update.send('A');expect(await update.next()).toBe('BUSY');
 expect(await second.close()).toBe(0);
 await update.send('A');expect(await update.next()).toBe('OK');expect(await update.close()).toBe(0);
 const allowed=guard('SH',undefined,undefined,join(directory,'user-c'));expect(await allowed.next()).toBe('READY');expect(await allowed.close()).toBe(0);
});

test('exclusive swap and downgrade keep updates excluded until candidate holds a shared lock', async () => {
 if(process.platform!=='darwin') return;
 const target=join(directory,'old.app'), candidate=join(directory,'new.app');
 await mkdir(target);await mkdir(candidate);await writeFile(join(target,'version'),'old');await writeFile(join(candidate,'version'),'new');
 const updater=guard('EX',target,candidate);
 expect(await updater.next()).toBe('READY');await updater.send('A');expect(await updater.next()).toBe('OK');
 const before=guard('SH');expect(await before.next()).toBe('BUSY');await before.close();
 await updater.send('S');expect(await updater.next()).toBe('OK');expect(await readFile(join(target,'version'),'utf8')).toBe('new');
 await updater.send('D');expect(await updater.next()).toBe('OK');
 const notReady=guard('SH');expect(await notReady.next()).toBe('BUSY');await notReady.close();
 const running=guard('CANDIDATE');expect(await running.next()).toBe('READY');
 const blocked=guard('EX',target,candidate);expect(await blocked.next()).toBe('BUSY');await blocked.close();
 expect(await updater.close()).toBe(0);
 const normal=guard('SH');expect(await normal.next()).toBe('READY');
 const stillBlocked=guard('EX',target,candidate);expect(await stillBlocked.next()).toBe('READY');await stillBlocked.send('A');expect(await stillBlocked.next()).toBe('BUSY');await stillBlocked.close();
 expect(await normal.close()).toBe(0);expect(await running.close()).toBe(0);
 const next=guard('EX',target,candidate);expect(await next.next()).toBe('READY');await next.send('A');expect(await next.next()).toBe('OK');await next.close();
});

test('process death and EOF release locks, and EOF never initiates a swap', async () => {
 if(process.platform!=='darwin') return;
 const target=join(directory,'death-old.app'), candidate=join(directory,'death-new.app');
 await mkdir(target);await mkdir(candidate);await writeFile(join(target,'version'),'old');await writeFile(join(candidate,'version'),'new');
 const owner=guard('EX',target,candidate);expect(await owner.next()).toBe('READY');await owner.send('A');expect(await owner.next()).toBe('OK');owner.process.kill('SIGKILL');await owner.close();
 const afterKill=guard('EX',target,candidate);expect(await afterKill.next()).toBe('READY');await afterKill.send('A');expect(await afterKill.next()).toBe('OK');afterKill.process.stdin.end();expect(await afterKill.close()).toBe(0);
 expect(await readFile(join(target,'version'),'utf8')).toBe('old');expect(await readFile(join(candidate,'version'),'utf8')).toBe('new');
 const afterEof=guard('SH');expect(await afterEof.next()).toBe('READY');await afterEof.close();
});

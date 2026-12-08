import { expect, test } from 'bun:test';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { DesktopDataCompatibilityError, Host } from '../src/host';
import { runtimeExecutable } from '../src/platform';

for (const force of [false, true]) test(`native desktop host starts with bundled Node and ${force ? 'force stops its process tree' : 'shuts down through IPC'}`, async () => {
  const root = await mkdtemp(join(tmpdir(), 'worka-host-platform-'));
  const runtime = join(root, '运行时 空格'), workspace = join(root, 'workspace');
  let host: Host | undefined;
  try {
    await mkdir(join(runtime, 'bin'), { recursive: true }); await mkdir(workspace);
    const cli = join(runtime, 'node_modules/@deepseek-ai/dsh/lib'); await mkdir(cli, { recursive: true });
    if (force) {
      const voice = join(runtime, 'node_modules/@deepseek-ai/dsh-experimental-voice-input-bundle');
      await mkdir(voice, { recursive: true });
      await writeFile(join(voice, 'package.json'), JSON.stringify({ exports: { './cordis.patch.yml': './actual-patch.yml' } }));
      await writeFile(join(voice, 'actual-patch.yml'), '[]');
    }
    const node = process.env.WORKA_TEST_NODE ?? Bun.which('node');
    if (!node) throw new Error('Node 24+ is required for native host verification');
    await copyFile(node, runtimeExecutable(runtime, 'node'));
    await writeFile(join(cli, 'bin.js'), `
      const { spawn } = require('node:child_process');
      const { writeFileSync } = require('node:fs');
      writeFileSync('host-args.json', JSON.stringify(process.argv.slice(2)));
      const child = ${force} ? spawn(process.execPath, ['-e', 'setInterval(()=>{}, 1000)'], { windowsHide: true, stdio: 'ignore' }) : undefined;
      if (child) writeFileSync('child.pid', String(child.pid));
      process.send({ channel: 'worka-desktop', type: 'ready', port: 12345 });
      process.on('message', message => { if (message.method === 'shutdown') { writeFileSync('stop-reason', message.input?.reason ?? 'missing'); process.exit(0); } });
      setInterval(()=>{}, 1000);
    `);
    host = new Host(runtime, join(root, 'home'), join(root, 'patch.json'), workspace, () => {});
    const ready = once(host, 'ready'); host.start(); await ready;
    expect(host.port).toBe(12345);
    const args=JSON.parse(await readFile(join(workspace,'host-args.json'),'utf8'));
    if (force) {
      expect(host.voicePatch).toEndWith('actual-patch.yml');
      expect(args).toContain(host.voicePatch);
      expect(args.indexOf(host.voicePatch)).toBeLessThan(args.indexOf(host.patch));
    } else {
      expect(host.voicePatch).toBeUndefined();
      expect(args.filter((arg: string) => arg === '--patch')).toHaveLength(1);
    }
    if (force) await host.forceStop(); else { expect(await host.stop('update')).toBe(true); expect(await readFile(join(workspace, 'stop-reason'), 'utf8')).toBe('update'); }
    expect(host.child).toBeUndefined();
    if (force && process.platform === 'win32') {
      const pid = Number(await readFile(join(workspace, 'child.pid'), 'utf8'));
      expect(() => process.kill(pid, 0)).toThrow();
    }
  } finally {
    if (host?.child) await host.forceStop();
    for (let attempt = 0; ; attempt++) {
      try { await rm(root, { recursive: true, force: true }); break; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EBUSY' || attempt === 20) throw error; await new Promise(done => setTimeout(done, 200)); }
    }
  }
}, 20_000);

test('desktop host reports a storage format rejection before readiness', async () => {
  const root = await mkdtemp(join(tmpdir(), 'worka-host-incompatible-'));
  let host: Host | undefined;
  try {
    const node = process.env.WORKA_TEST_NODE ?? Bun.which('node');
    if (!node) throw new Error('Node 24+ is required for native host verification');
    await mkdir(join(root, 'bin'));
    const cli = join(root, 'node_modules/@deepseek-ai/dsh/lib');
    await mkdir(cli, { recursive: true });
    await copyFile(node, runtimeExecutable(root, 'node'));
    await writeFile(join(cli, 'bin.js'), `
      process.send({ channel: 'worka-desktop', type: 'startup-data-incompatible' });
      setInterval(() => {}, 1000);
    `);
    host = new Host(root, join(root, 'home'), join(root, 'patch.json'), root, () => {});
    const failure = once(host, 'failure');
    host.start();
    const [error] = await failure;
    expect(error).toBeInstanceOf(DesktopDataCompatibilityError);
    expect(host.port).toBe(0);
    await host.forceStop();
  } finally {
    if (host?.child) await host.forceStop();
    await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
  }
}, 20_000);

test('Host.environment() and started host process strip ELECTRON_RUN_AS_NODE, NODE_PATH, and NODE_OPTIONS from child shells', async () => {
  const root = await mkdtemp(join(tmpdir(), 'worka-host-env-clean-'));
  const previousRunAsNode = process.env.ELECTRON_RUN_AS_NODE;
  const previousNodePath = process.env.NODE_PATH;
  const previousNodeOptions = process.env.NODE_OPTIONS;
  const previousGuard = process.env.worka_desktop_parent_guard;
  let host: Host | undefined;
  try {
    process.env.ELECTRON_RUN_AS_NODE = '1';
    process.env.NODE_PATH = '/inherited/node_path';
    process.env.NODE_OPTIONS = '--inspect';
    process.env.worka_desktop_parent_guard = 'untrusted';
    const { writeRuntimeLaunchers } = await import('../scripts/runtime-launchers');
    await mkdir(join(root, 'bin'), { recursive: true });
    await writeRuntimeLaunchers(root);
    const cli = join(root, 'node_modules/@deepseek-ai/dsh/lib');
    await mkdir(cli, { recursive: true });
    const node = process.env.WORKA_TEST_NODE ?? Bun.which('node');
    if (!node) throw new Error('Node 24+ is required');
    await copyFile(node, runtimeExecutable(root, 'node'));
    await writeFile(join(cli, 'bin.js'), `
      const { execFileSync } = require('node:child_process');
      const { writeFileSync } = require('node:fs');
      const shellEnv = execFileSync('/bin/sh', ['-c', 'env'], { encoding: 'utf8' });
      writeFileSync('shell-env.txt', shellEnv);
      process.send({ channel: 'worka-desktop', type: 'ready', port: 23456 });
      process.on('message', message => { if (message.method === 'shutdown') process.exit(0); });
      setInterval(() => {}, 1000);
    `);
    host = new Host(root, join(root, 'dsh'), join(root, 'patch.json'), root, () => {});
    const env = host.environment();
    expect(env.ELECTRON_RUN_AS_NODE).toBeUndefined();
    expect(env.NODE_PATH).toBeUndefined();
    expect(env.NODE_OPTIONS).toBeUndefined();
    expect(env.worka_desktop_parent_guard).toBeUndefined();
    const ready = once(host, 'ready');
    host.start();
    await ready;
    const shellEnv = await readFile(join(root, 'shell-env.txt'), 'utf8');
    expect(shellEnv).not.toContain('ELECTRON_RUN_AS_NODE=');
    expect(shellEnv).not.toContain('NODE_PATH=');
    expect(shellEnv).not.toContain('NODE_OPTIONS=');
    await host.stop('quit');
  } finally {
    if (previousRunAsNode === undefined) delete process.env.ELECTRON_RUN_AS_NODE; else process.env.ELECTRON_RUN_AS_NODE = previousRunAsNode;
    if (previousNodePath === undefined) delete process.env.NODE_PATH; else process.env.NODE_PATH = previousNodePath;
    if (previousNodeOptions === undefined) delete process.env.NODE_OPTIONS; else process.env.NODE_OPTIONS = previousNodeOptions;
    if (previousGuard === undefined) delete process.env.worka_desktop_parent_guard; else process.env.worka_desktop_parent_guard = previousGuard;
    if (host?.child) await host.forceStop();
    await rm(root, { recursive: true, force: true });
  }
});

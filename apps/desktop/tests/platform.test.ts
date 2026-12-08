import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, rm, rmdir, unlink, symlink, writeFile, lstat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { runtimeEnvironment, runtimeExecutable, terminateProcessTree } from '../src/platform';
import { desktopTarget, assertNativeBuild } from '../scripts/desktop-target';
import { auditRuntimeLinks, copyWindowsRuntime } from '../scripts/windows-runtime-links';

test('Windows child environments preserve PATH entries with one case-insensitive key', () => {
  const runtime = resolve('/test/runtime');
  const env = runtimeEnvironment(runtime, { Path: 'C:\\Windows;C:\\工具 空格', PATH: 'C:\\Git', KEEP: 'yes' }, 'win32');
  expect(env.PATH).toBe(`${resolve(runtime, 'bin')};C:\\Windows;C:\\工具 空格;C:\\Git`);
  expect(env.Path).toBeUndefined(); expect(env.KEEP).toBe('yes');
  expect(runtimeExecutable(runtime, 'node', 'win32')).toBe(resolve(runtime, 'bin/node.exe'));
  expect(runtimeExecutable(runtime, 'bun', 'darwin')).toBe(resolve(runtime, 'bin/bun'));
});

test('Windows force stop terminates only the owned PID tree and propagates failures', async () => {
  const calls: any[] = [];
  const execute: any = async (...args: any[]) => { calls.push(args); };
  const kill: any = () => { throw new Error('POSIX kill used on Windows'); };
  await terminateProcessTree(123, 'SIGKILL', 'win32', execute, kill);
  expect(calls[0][1]).toEqual(['/PID', '123', '/T', '/F']);
  await expect(terminateProcessTree(-1, 'SIGKILL', 'win32', execute, kill)).rejects.toThrow('Invalid');
  await expect(terminateProcessTree(123, 'SIGKILL', 'win32', (async () => { throw new Error('denied'); }) as any, kill)).rejects.toThrow('denied');
});

test('unsupported or mismatched native build hosts fail before preparation', () => {
  expect(desktopTarget('win32')).toEqual({ platform: 'win32', arch: 'x64' });
  expect(() => desktopTarget('linux')).toThrow('Desktop platform');
  expect(() => assertNativeBuild(desktopTarget('win32'), 'linux', 'x64')).toThrow('WSL');
  expect(() => assertNativeBuild(desktopTarget('win32'), 'win32', 'arm64')).toThrow('matching native');
});

test('packaging copies internal runtime links without changing the prepared graph', async () => {
  const root = await mkdtemp(join(tmpdir(), 'worka-runtime-links-'));
  try {
    const runtime = join(root, 'runtime'); await mkdir(join(runtime, 'worka'), { recursive: true });
    await mkdir(join(runtime, 'node_modules/@realiz3r'), { recursive: true }); await writeFile(join(runtime, 'worka/package.json'), '{"name":"@realiz3r/worka"}');
    const link = join(runtime, 'node_modules/@realiz3r/worka'); await symlink(join(runtime, 'worka'), link, process.platform === 'win32' ? 'junction' : 'dir');
    await symlink(root, join(runtime, 'external'), process.platform === 'win32' ? 'junction' : 'dir');
    const packaged = join(root, 'packaged');
    await expect(copyWindowsRuntime(runtime, packaged)).rejects.toThrow('External');
    expect((await lstat(link)).isSymbolicLink()).toBe(true);
    await (process.platform === 'win32' ? rmdir : unlink)(join(runtime, 'external'));
    const cycle = join(runtime, 'worka/loop');
    await symlink(join(runtime, 'worka'), cycle, process.platform === 'win32' ? 'junction' : 'dir');
    await expect(copyWindowsRuntime(runtime, packaged)).rejects.toThrow('Cyclic');
    await (process.platform === 'win32' ? rmdir : unlink)(cycle);
    await auditRuntimeLinks(runtime);
    await writeFile(join(runtime, 'worka/package.json'), '{"name":"@realiz3r/worka","edition":"internal"}');
    await copyWindowsRuntime(runtime, packaged);
    expect((await lstat(link)).isSymbolicLink()).toBe(true);
    const installed = join(packaged, 'node_modules/@realiz3r/worka');
    expect((await lstat(installed)).isSymbolicLink()).toBe(false);
    expect(await readFile(join(installed, 'package.json'), 'utf8')).toBe('{"name":"@realiz3r/worka","edition":"internal"}');
  } finally { await rm(root, { recursive: true, force: true }); }
});

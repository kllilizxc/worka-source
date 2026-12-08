import { expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { revealDesktopSource } from '../src/source-folder';

test('native reveal resolves only desktopId through the trusted local host', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'worka-source-reveal-'));
  const calls: unknown[] = [], revealed: string[] = [];
  try {
    const local = { request: async (method: string, input: unknown) => { calls.push([method, input]); return { directory }; } };
    expect(await revealDesktopSource({ desktopId: 'desktop-a' }, local, () => true, path => revealed.push(path))).toEqual({ revealed: true });
    expect(calls).toEqual([['desktop.source', { desktopId: 'desktop-a' }]]);
    expect(revealed).toEqual([directory]);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('arbitrary paths, URLs, missing IDs and extra renderer fields never reach host or OS', async () => {
  const local = { request: async () => { throw new Error('must not request'); } };
  for (const input of [null, '/tmp/source', 'https://example.com', {}, { desktopId: '' }, { desktopId: 'a', path: '/tmp/source' }, { desktopId: 'a', url: 'https://example.com' }]) {
    await expect(revealDesktopSource(input, local, () => true, () => { throw new Error('must not reveal'); })).rejects.toThrow('Invalid desktop source request');
  }
});

test('legacy null, non-directory and URL host responses cannot be opened', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'worka-source-invalid-'));
  const file = join(directory, 'file'); await writeFile(file, 'fixture');
  try {
    for (const project of [null, { directory: file }, { directory: 'https://example.com/source' }, { directory: 'relative/source' }]) {
      await expect(revealDesktopSource({ desktopId: 'a' }, { request: async () => project }, () => true, () => { throw new Error('must not reveal'); })).rejects.toThrow('Desktop source folder is unavailable');
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('navigation or host replacement during trusted lookup cancels the old reveal', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'worka-source-stale-'));
  try {
    await expect(revealDesktopSource({ desktopId: 'a' }, { request: async () => ({ directory }) }, () => false, () => { throw new Error('must not reveal'); })).rejects.toThrow('Desktop selection changed');
  } finally { await rm(directory, { recursive: true, force: true }); }
});

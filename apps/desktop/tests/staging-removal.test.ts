import { expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeStagingDirectory } from '../src/staging-removal';

const cleanupTest = test.skipIf(process.platform === 'win32');
const electronProcess = process as Omit<NodeJS.Process, 'noAsar'> & { noAsar?: boolean };
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'worka-staging-retire-')), directory = join(root, '.worka-update-test');
  await mkdir(join(directory, 'Worka.app'), { recursive: true });
  await writeFile(join(directory, 'Worka.app', 'app.asar'), 'old program');
  for (const [name, bytes] of Object.entries({ 'transaction.json': '{"roundId":"retained"}', 'app-update-swap': 'native guard',
    'state.json': '{"state":"healthy"}', 'staging-owner.json': '{"pid":2147483647}', 'app-update-helper.cjs': 'helper source' }))
    await writeFile(join(directory, name), bytes);
  const commit = join(root, 'commit.json'); await writeFile(commit, '{"format":1}');
  return { root, directory, commit };
}

cleanupTest('bulk cleanup failure leaves its transaction, terminal state and recovery executable together', async () => {
  const f = await fixture(), remove = fs.rmSync;
  electronProcess.noAsar = false;
  const intercept = spyOn(fs, 'rmSync').mockImplementation((path, options) => {
    remove(path, options);
    if (String(path) === join(f.directory, 'Worka.app')) throw new Error('interrupted bulk cleanup');
  });
  try {
    await expect(removeStagingDirectory(f.directory)).rejects.toThrow('interrupted bulk cleanup');
    expect(electronProcess.noAsar).toBe(false);
    expect(await readFile(join(f.directory, 'app-update-swap'), 'utf8')).toBe('native guard');
    expect(JSON.parse(await readFile(join(f.directory, 'transaction.json'), 'utf8')).roundId).toBe('retained');
    expect(JSON.parse(await readFile(join(f.directory, 'state.json'), 'utf8')).state).toBe('healthy');
    expect(await readFile(f.commit, 'utf8')).toBe('{"format":1}');
  } finally { intercept.mockRestore(); delete electronProcess.noAsar; }
  try { await removeStagingDirectory(f.directory); expect(fs.existsSync(f.directory)).toBe(false); }
  finally { await rm(f.root, { recursive: true, force: true }); }
});

cleanupTest('transaction retirement is persisted before its native recovery files are removed', async () => {
  const f = await fixture(), remove = fs.rmSync, sync = fs.fsyncSync;
  let retired = false, persisted = false, guardRemoved = false;
  electronProcess.noAsar = false;
  const syncIntercept = spyOn(fs, 'fsyncSync').mockImplementation(handle => {
    sync(handle);
    if (retired) persisted = true;
  });
  const removeIntercept = spyOn(fs, 'rmSync').mockImplementation((path, options) => {
    expect(electronProcess.noAsar).toBe(true);
    if (String(path) === join(f.directory, 'transaction.json')) {
      expect(fs.existsSync(join(f.directory, 'Worka.app'))).toBe(false);
      expect(fs.existsSync(join(f.directory, 'app-update-helper.cjs'))).toBe(false);
      expect(fs.readFileSync(join(f.directory, 'app-update-swap'), 'utf8')).toBe('native guard');
      expect(fs.existsSync(join(f.directory, 'state.json'))).toBe(true);
      expect(fs.existsSync(f.commit)).toBe(true);
      remove(path, options); retired = true; return;
    }
    if (String(path) === join(f.directory, 'app-update-swap')) {
      expect(retired).toBe(true); expect(persisted).toBe(true);
      expect(fs.existsSync(join(f.directory, 'transaction.json'))).toBe(false);
      expect(fs.existsSync(join(f.directory, 'staging-owner.json'))).toBe(true);
      guardRemoved = true;
    }
    remove(path, options);
  });
  try {
    await removeStagingDirectory(f.directory);
    expect(guardRemoved).toBe(true); expect(fs.existsSync(f.directory)).toBe(false);
    expect(electronProcess.noAsar).toBe(false);
    expect(await readFile(f.commit, 'utf8')).toBe('{"format":1}');
  } finally { removeIntercept.mockRestore(); syncIntercept.mockRestore(); delete electronProcess.noAsar; await rm(f.root, { recursive: true, force: true }); }
});

cleanupTest('a failed directory flush retains recovery files and orphan ownership for another cleanup attempt', async () => {
  const f = await fixture(); electronProcess.noAsar = false;
  const intercept = spyOn(fs, 'fsyncSync').mockImplementation(() => { throw new Error('directory flush failed'); });
  try {
    await expect(removeStagingDirectory(f.directory)).rejects.toThrow('directory flush failed');
    expect(fs.existsSync(join(f.directory, 'app-update-swap'))).toBe(true);
    expect(fs.existsSync(join(f.directory, 'state.json'))).toBe(true);
    expect(fs.existsSync(join(f.directory, 'staging-owner.json'))).toBe(true);
    expect(electronProcess.noAsar).toBe(false);
  } finally { intercept.mockRestore(); delete electronProcess.noAsar; }
  try { await removeStagingDirectory(f.directory); expect(fs.existsSync(f.directory)).toBe(false); }
  finally { await rm(f.root, { recursive: true, force: true }); }
});

import { expect, test } from 'bun:test';
import { createRequire } from 'node:module';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { shareRuntimeZod } from '../scripts/share-runtime-zod';

async function fixture(different = false) {
  const root = await mkdtemp(join(tmpdir(), 'worka-share-zod-'));
  const packages = { 'node_modules/zod': { version: '4.6.1', integrity: 'sha512-new' },
    'node_modules/a/node_modules/zod': { version: '4.4.3', integrity: 'sha512-old' },
    'node_modules/b/node_modules/zod': { version: '4.4.3', integrity: 'sha512-old' } };
  for (const [path, entry] of Object.entries(packages)) {
    await mkdir(join(root, path), { recursive: true });
    await writeFile(join(root, path, 'package.json'), JSON.stringify({ name: 'zod', version: entry.version, type: 'module' }));
    await writeFile(join(root, path, 'index.js'), `export class Schema {}\n${different && path.includes('/b/') ? '// changed contents' : ''}`);
  }
  await writeFile(join(root, 'package-lock.json'), JSON.stringify({ packages }));
  return root;
}

test('identical pinned libraries share Node module identity while other versions stay separate', async () => {
  const root = await fixture();
  try {
    const lock = await readFile(join(root, 'package-lock.json'), 'utf8');
    expect(await shareRuntimeZod(root)).toEqual({ shared: process.platform === 'win32' ? 0 : 1, versions: 2 });
    const a = await realpath(join(root, 'node_modules/a/node_modules/zod/index.js'));
    const b = await realpath(join(root, 'node_modules/b/node_modules/zod/index.js'));
    expect(a).not.toBe(await realpath(join(root, 'node_modules/zod/index.js')));
    if (process.platform === 'win32') expect(a).not.toBe(b);
    else {
      expect(a).toBe(b);
      const result = Bun.spawnSync(['node', '--input-type=module', '-e', `const a=await import(${JSON.stringify(join(root,'node_modules/a/node_modules/zod/index.js'))}),b=await import(${JSON.stringify(join(root,'node_modules/b/node_modules/zod/index.js'))});if(a.Schema!==b.Schema)process.exit(1)`]);
      expect(result.exitCode).toBe(0);
    }
    expect(await shareRuntimeZod(root)).toEqual({ shared: 0, versions: 2 });
    expect(await readFile(join(root, 'package-lock.json'), 'utf8')).toBe(lock);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('Windows hoists identical scoped copies into portable ordinary directories and updates both locks', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'worka-share-zod-win32-')));
  const packages = { 'node_modules/zod': { version: '4.6.1', integrity: 'sha512-new' },
    'node_modules/@scope/a/node_modules/zod': { version: '4.4.3', integrity: 'sha512-old' },
    'node_modules/@scope/b/node_modules/zod': { version: '4.4.3', integrity: 'sha512-old' },
    'node_modules/other/node_modules/zod': { version: '4.4.3', integrity: 'sha512-old' } };
  try {
    for (const [path, entry] of Object.entries(packages)) {
      await mkdir(join(root, path), { recursive: true });
      await writeFile(join(root, path, 'package.json'), JSON.stringify({ name: 'zod', version: entry.version, type: 'module' }));
      await writeFile(join(root, path, 'index.js'), 'export class Schema {}\n');
    }
    await writeFile(join(root, 'package-lock.json'), JSON.stringify({ packages }));
    await writeFile(join(root, 'node_modules/.package-lock.json'), JSON.stringify({ packages }));
    expect(await shareRuntimeZod(root, { platform: 'win32' })).toEqual({ shared: 1, versions: 2 });
    const scoped = join(root, 'node_modules/@scope/node_modules/zod/index.js');
    for (const name of ['a', 'b']) {
      expect(createRequire(join(root, `node_modules/@scope/${name}/package.json`)).resolve('zod')).toBe(scoped);
    }
    expect(createRequire(join(root, 'node_modules/other/package.json')).resolve('zod')).toBe(join(root, 'node_modules/other/node_modules/zod/index.js'));
    expect(createRequire(join(root, 'package.json')).resolve('zod')).toBe(join(root, 'node_modules/zod/index.js'));
    for (const name of ['package-lock.json', 'node_modules/.package-lock.json']) {
      const lock = JSON.parse(await readFile(join(root, name), 'utf8'));
      expect(lock.packages['node_modules/@scope/a/node_modules/zod']).toBeUndefined();
      expect(lock.packages['node_modules/@scope/b/node_modules/zod']).toBeUndefined();
      expect(lock.packages['node_modules/@scope/node_modules/zod']).toEqual(packages['node_modules/@scope/a/node_modules/zod']);
      expect(lock.packages['node_modules/other/node_modules/zod']).toBeDefined();
    }
    const lock = await readFile(join(root, 'package-lock.json'), 'utf8');
    expect(await shareRuntimeZod(root, { platform: 'win32' })).toEqual({ shared: 0, versions: 2 });
    expect(await readFile(join(root, 'package-lock.json'), 'utf8')).toBe(lock);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('same version and lock integrity cannot hide differing installed bytes', async () => {
  const root = await fixture(true);
  try {
    await expect(shareRuntimeZod(root)).rejects.toThrow('different runtime Zod contents');
    expect(await realpath(join(root, 'node_modules/a/node_modules/zod'))).not.toBe(await realpath(join(root, 'node_modules/b/node_modules/zod')));
  } finally { await rm(root, { recursive: true, force: true }); }
});

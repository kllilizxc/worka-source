import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { copyWindowsRuntime } from '../scripts/windows-runtime-links.ts';

test('materialization permits shared package directories and rejects a cycle before copying', async t => {
  const scratch = await mkdtemp(join(tmpdir(), 'worka-runtime-links-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const runtime = join(scratch, 'runtime'), target = join(runtime, 'packages/shared');
  await mkdir(target, { recursive: true });
  await writeFile(join(target, 'index.js'), 'shared');
  for (const alias of ['first', 'second']) await symlink(target, join(runtime, alias), 'junction');

  const output = join(scratch, 'portable');
  await copyWindowsRuntime(runtime, output);
  for (const alias of ['first', 'second']) assert.equal(await readFile(join(output, alias, 'index.js'), 'utf8'), 'shared');

  await symlink(runtime, join(target, 'ancestor'), 'junction');
  const rejected = join(scratch, 'rejected');
  await assert.rejects(copyWindowsRuntime(runtime, rejected), /Cyclic runtime link/);
  await assert.rejects(readFile(join(rejected, 'packages/shared/index.js')), { code: 'ENOENT' });
});

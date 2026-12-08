import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { finalizeRuntime } from '../scripts/finalize-runtime.mjs';

test('Windows finalization retains dependency declarations for packaging and note authoring', async () => {
  const runtime = await mkdtemp(join(tmpdir(), 'worka-finalize-'));
  const file = async (path, bytes) => {
    const target = join(runtime, path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, bytes);
  };
  try {
    await file('release.json', JSON.stringify({ platform: 'win32', arch: 'x64' }));
    await file('worka/package.json', JSON.stringify({ name: '@realiz3r/worka', version: '1.0.0' }));
    const archive = gzipSync(Buffer.alloc(1024));
    const provider = 'worka/dist/providers/wechat/runtime/';
    await file(provider + 'wechat-runtime-darwin-arm64.tar.gz', archive);
    await file(provider + 'release.json', JSON.stringify({ platform: 'darwin', arch: 'arm64',
      version: '1.0.0', archive: 'wechat-runtime-darwin-arm64.tar.gz',
      sha256: createHash('sha256').update(archive).digest('hex') }));
    const declarations = ['date-fns/index.d.ts', 'date-fns/index.d.cts',
      'react-day-picker/dist/esm/index.d.ts', '@types/react/index.d.ts',
      '@adobe/react-spectrum/dist/types.d.ts'];
    for (const path of declarations) await file('node_modules/' + path, 'export declare const value: string;\n');
    const summary = await finalizeRuntime(runtime);
    assert.ok(summary.files > 0);
    for (const path of declarations)
      assert.equal(await readFile(join(runtime, 'node_modules', path), 'utf8'), 'export declare const value: string;\n');
  } finally { await rm(runtime, { recursive: true, force: true }); }
});

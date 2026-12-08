import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { verifyConnectionWorker } from '../scripts/verify-runtime-startup.mjs';

test('packaged Electron connection worker resolves SDK imports outside node_modules', async () => {
 if (process.platform !== 'darwin') return;
 const home = await mkdtemp(join(tmpdir(), 'worka-electron-connection-'));
 try {
  const runtime = join(home, 'runtime'), dist = join(runtime, 'node_modules/@realiz3r/worka/dist');
  await mkdir(dist, { recursive: true });
  const result = await Bun.build({ entrypoints: [resolve(import.meta.dir, '../../../src/connection-worker-entry.ts')], target: 'node', format: 'esm', minify: true });
  expect(result.success).toBe(true);
  await Bun.write(join(dist, 'connection-worker.js'), result.outputs[0]!);
  await Bun.write(join(runtime, 'package.json'), JSON.stringify({type:'module'}));
  const electron = resolve(import.meta.dir, '../node_modules/electron/dist/Electron.app/Contents/MacOS/Electron');
  await verifyConnectionWorker({ electron, runtime, home, env: {...process.env, ELECTRON_RUN_AS_NODE:'1'} });
 } finally { await rm(home, { recursive: true, force: true }); }
}, 60_000);

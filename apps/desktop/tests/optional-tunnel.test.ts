import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { makeTunnelOptional, stageTunnelAsset, tunnelSpec } from '../scripts/optional-tunnel.mjs';
import { writeRuntimeLaunchers } from '../scripts/runtime-launchers';

test('optional tunnel verifies assets, retries offline, shares downloads and preserves cancellation', async () => {
 const root = await mkdtemp(join(tmpdir(), 'worka-optional-tunnel-'));
 try {
  const runtime = join(root, 'runtime'), modulesRoot = join(root, 'data/node_modules');
  await mkdir(join(runtime, 'bin'), {recursive:true});
  const bytes = Buffer.from('audited tunnel fixture'), sha256 = createHash('sha256').update(bytes).digest('hex');
  const receipt = { platform:'darwin', arch:'arm64', binary:'bin/worka-tunnel', bytes:bytes.length, sha256, sourceLockSha256:'a'.repeat(64) };
  await writeFile(join(runtime, 'release.json'), JSON.stringify({version:'1.2.3',edition:'external',platform:'darwin',arch:'arm64',connectionClient:receipt}));
  await writeFile(join(runtime, 'connection-client.json'), JSON.stringify(receipt));
  await writeFile(join(runtime, 'bin/worka-tunnel'), bytes);
  const spec = await tunnelSpec(runtime);
  await writeFile(join(runtime, 'agents.json'), JSON.stringify({agents:[],optionalPackages:[],optionalBinaries:[spec]}));
  await writeRuntimeLaunchers(runtime, false);
  const staged = await stageTunnelAsset(runtime, root);
  expect(await readFile(staged.path)).toEqual(bytes);
  await makeTunnelOptional(runtime);
  await expect(access(join(runtime, 'bin/worka-tunnel'))).rejects.toThrow();
  const helper = await import(resolve(runtime, 'bin/optional-package.mjs'));
  const source = {provider:'github',host:'github.com',owner:'test',repo:'private',requiresAuth:true};
  const base = {runtime,modulesRoot,source,authorize:async()=>({token:'fixture-token'})};
  await expect(helper.ensureOptionalRuntimeBinary('worka-tunnel',{...base,fetch:async()=>{throw new Error('offline')}})).rejects.toThrow('离线或网络不可用');
  await expect(helper.ensureOptionalRuntimeBinary('worka-tunnel',{...base,authorize:async()=>({})})).rejects.toThrow('读取授权');
  const metadata = () => new Response(JSON.stringify({tag_name:'v1.2.3',assets:[{name:spec.asset,id:7,size:bytes.length}]}));
  await expect(helper.ensureOptionalRuntimeBinary('worka-tunnel',{...base,fetch:async (url:URL) => url.pathname.includes('/tags/') ? metadata() : new Response(Buffer.alloc(bytes.length))})).rejects.toThrow('完整性校验失败');
  let calls = 0, release!: () => void;
  const pause = new Promise<void>(done => { release = done; });
  const fetcher = async (url:URL, init:RequestInit) => {
   calls++;
   const headers = init.headers as Record<string,string>;
   if (url.pathname.includes('/tags/')) { expect(headers.authorization).toBe('Bearer fixture-token'); await pause; return metadata(); }
   if (url.origin === 'https://api.github.com') { expect(headers.authorization).toBe('Bearer fixture-token'); return new Response(null,{status:302,headers:{location:'https://storage.example.test/tunnel'}}); }
   expect(headers.authorization).toBeUndefined(); return new Response(bytes);
  };
  const controller = new AbortController();
  const cancelled = helper.ensureOptionalRuntimeBinary('worka-tunnel',{...base,fetch:fetcher,signal:controller.signal});
  const survivor = helper.ensureOptionalRuntimeBinary('worka-tunnel',{...base,fetch:fetcher});
  controller.abort(new Error('cancelled'));
  await expect(cancelled).rejects.toThrow('cancelled'); release();
  const path = await survivor;
  expect(await readFile(path)).toEqual(bytes); expect(calls).toBe(3);
  expect(await helper.ensureOptionalRuntimeBinary('worka-tunnel',{...base,fetch:async()=>{throw Error('offline')}})).toBe(path);
 } finally { await rm(root,{recursive:true,force:true}); }
}, 30_000);

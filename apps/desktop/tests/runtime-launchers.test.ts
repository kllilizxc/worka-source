import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { writeRuntimeLaunchers } from '../scripts/runtime-launchers';
import { runtimeEnvironment, runtimeNodeExecutable } from '../src/platform';

for (const configured of [false, true]) test(`optional tunnel downloads anonymously from ${configured ? 'its configured public feed' : 'the external public fallback'}`, async () => {
  const root = await mkdtemp(join(tmpdir(), 'worka-public-tunnel-'));
  try {
    const runtime = join(root, 'runtime'), bytes = Buffer.from('verified Windows tunnel fixture');
    const version = '1.2.3', asset = `Worka-Tunnel-${version}-win32-x64.exe`;
    await writeRuntimeLaunchers(runtime, true);
    await writeFile(join(runtime, 'release.json'), JSON.stringify({ edition: 'external' }));
    await writeFile(join(runtime, 'agents.json'), JSON.stringify({ optionalBinaries: [{
      id: 'worka-tunnel', version, asset, executable: 'worka-tunnel.exe',
      bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'),
    }] }));
    const repository = configured ? 'example/public-worka' : 'kllilizxc/worka-releases';
    if (configured) await writeFile(join(runtime, 'app-updates.json'), JSON.stringify({
      provider: 'github', host: 'github.com', owner: 'example', repo: 'public-worka',
    }));
    const launcher = await import(pathToFileURL(join(runtime, 'bin/optional-package.mjs')).href);
    const requests: string[] = [];
    let authorizationCalls = 0;
    const installed = await launcher.ensureOptionalRuntimeBinary('worka-tunnel', {
      runtime, modulesRoot: join(root, 'modules'),
      authorize: async () => { authorizationCalls++; throw new Error('stored GitHub authorization unavailable'); },
      fetch: async (url: URL, options: RequestInit) => {
        requests.push(String(url));
        expect(new Headers(options.headers).has('authorization')).toBe(false);
        if (String(url).endsWith(`/releases/tags/v${version}`))
          return Response.json({ tag_name: 'v' + version, assets: [{ id: 42, name: asset, size: bytes.length }] });
        expect(String(url)).toBe(`https://api.github.com/repos/${repository}/releases/assets/42`);
        return new Response(bytes);
      },
    });
    expect(authorizationCalls).toBe(0);
    expect(requests).toEqual([
      `https://api.github.com/repos/${repository}/releases/tags/v${version}`,
      `https://api.github.com/repos/${repository}/releases/assets/42`,
    ]);
    expect(await readFile(installed)).toEqual(bytes);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('optional tunnel keeps private feeds gated by their own authorization', async () => {
  const root = await mkdtemp(join(tmpdir(), 'worka-private-tunnel-'));
  try {
    const runtime = join(root, 'runtime'), bytes = Buffer.from('private tunnel fixture');
    const version = '1.2.3', asset = `Worka-Tunnel-${version}-win32-x64.exe`;
    await writeRuntimeLaunchers(runtime, true);
    await writeFile(join(runtime, 'agents.json'), JSON.stringify({ optionalBinaries: [{
      id: 'worka-tunnel', version, asset, executable: 'worka-tunnel.exe',
      bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'),
    }] }));
    const source = { provider: 'github', host: 'git.example.test', owner: 'team', repo: 'worka', requiresAuth: true };
    await writeFile(join(runtime, 'app-updates.json'), JSON.stringify(source));
    const launcher = await import(pathToFileURL(join(runtime, 'bin/optional-package.mjs')).href);
    let requests = 0;
    const options = {
      runtime, modulesRoot: join(root, 'modules'),
      fetch: async (url: URL, options: RequestInit) => {
        requests++;
        expect(new Headers(options.headers).get('authorization')).toBe('Bearer private-fixture-token');
        if (String(url).endsWith(`/releases/tags/v${version}`))
          return Response.json({ tag_name: 'v' + version, assets: [{ id: 42, name: asset, size: bytes.length }] });
        return new Response(bytes);
      },
    };
    await expect(launcher.ensureOptionalRuntimeBinary('worka-tunnel', { ...options, authorize: async () => ({}) })).rejects.toThrow('读取授权');
    expect(requests).toBe(0);
    const installed = await launcher.ensureOptionalRuntimeBinary('worka-tunnel', {
      ...options, authorize: async (actual: unknown) => { expect(actual).toEqual(source); return { token: 'private-fixture-token' }; },
    });
    expect(requests).toBe(2);
    expect(await readFile(installed)).toEqual(bytes);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('Electron host self-spawns use Node mode without leaking it to unrelated commands', async () => {
  if (process.platform !== 'darwin') return;
  const root=await mkdtemp(join(tmpdir(),'worka-self-spawn-'));
  try {
    await writeRuntimeLaunchers(root);
    const electron=resolve(import.meta.dir,'../node_modules/electron/dist/Electron.app/Contents/MacOS/Electron');
    const forkScript=join(root,'fork.cjs');await writeFile(forkScript,"process.send({node:process.env.ELECTRON_RUN_AS_NODE??null,electron:!!process.versions.electron});process.exit(0);\n");
    const script=`const cp=require('node:child_process'),{promisify}=require('node:util');
      (async()=>{const p=process.execPath, expr='process.stdout.write(process.env.ELECTRON_RUN_AS_NODE||"missing")';
      const sync=cp.spawnSync(p,['-e',expr],{encoding:'utf8',env:{PATH:process.env.PATH},timeout:10000});
      const spawned=await new Promise((ok,no)=>{const c=cp.spawn(p,['-e',expr],{env:{PATH:process.env.PATH}});let out='';c.stdout.on('data',x=>out+=x);c.on('error',no);c.on('close',code=>code?no(Error('spawn failed')):ok(out))});
      const file=cp.execFileSync(p,['-e',expr],{encoding:'utf8',env:{PATH:process.env.PATH},timeout:10000});
      const promised=await promisify(cp.execFile)(p,['-e',expr],{env:{PATH:process.env.PATH},timeout:10000});
      const esm=await import('node:child_process');const esmResult=esm.spawnSync(p,['-e',expr],{encoding:'utf8',timeout:10000});
      const ordinary=cp.spawnSync('/usr/bin/env',[],{encoding:'utf8'});
      const fork=await new Promise((ok,no)=>{const c=cp.fork(process.argv[1],[],{env:{PATH:process.env.PATH},silent:true});c.on('message',ok);c.on('error',no);setTimeout(()=>no(Error('fork timeout')),10000).unref()});
      process.stdout.write(JSON.stringify({parent:process.env.ELECTRON_RUN_AS_NODE??null,sync:sync.stdout,spawned,file,promised:promised.stdout,esm:esmResult.stdout,fork,ordinary:ordinary.stdout.includes('ELECTRON_RUN_AS_NODE=')}));})().catch(e=>{console.error(e);process.exitCode=1});`;
    const result=spawnSync(electron,['--require',join(root,'bin/node-preload.cjs'),'-e',script,forkScript],{
      env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},encoding:'utf8',timeout:45000,
    });
    expect({status:result.status,error:result.stderr}).toEqual({status:0,error:''});
    expect(JSON.parse(result.stdout)).toEqual({parent:null,sync:'1',spawned:'1',file:'1',promised:'1',esm:'1',fork:{node:null,electron:true},ordinary:false});
  } finally {await rm(root,{recursive:true,force:true});}
}, 60_000);

test('packaged npm wrapper runs under ELECTRON_RUN_AS_NODE=1 and preserves a spaced argument', async () => {
  const root = await mkdtemp(join(tmpdir(), 'worka-launchers-'));
  try {
    const runtime = join(root, '运行时 空格');
    await mkdir(join(runtime, 'bin'), { recursive: true });
    await writeRuntimeLaunchers(runtime);
    const node = runtimeNodeExecutable(runtime);
    await writeFile(join(runtime, 'bin/.electron-path'), node + '\n');
    const command = process.platform === 'win32'
      ? ['cmd.exe', '/d', '/s', '/c', `""${join(runtime, 'bin/npm.cmd')}" "value with spaces""`]
      : [join(runtime, 'bin/npm'), 'value with spaces'];
    const child = Bun.spawn(command, {
      env: { ...runtimeEnvironment(runtime), WORKA_TEST_NODE: '/untrusted/override' },
      windowsVerbatimArguments: process.platform === 'win32',
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect({ code, error: code ? err : '' }).toEqual({ code: 0, error: '' });
    expect(JSON.parse(out.trim())).toEqual({ tool: 'npm', bun: null, args: ['value with spaces'] });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('packaged pnpm wrapper installs and removes local tarball plugins in a profile', async () => {
  const root = await mkdtemp(join(tmpdir(), 'worka-launchers-plugin-'));
  try {
    const runtime = join(root, 'runtime'), profile = join(root, 'profile'), pkgSrc = join(root, 'src/package');
    await mkdir(join(runtime, 'bin'), { recursive: true });
    await mkdir(profile, { recursive: true });
    await mkdir(pkgSrc, { recursive: true });
    await writeRuntimeLaunchers(runtime);
    await writeFile(join(profile, 'package.json'), JSON.stringify({ name: 'web-profile', private: true, dependencies: {} }));
    await writeFile(join(pkgSrc, 'package.json'), JSON.stringify({ name: '@example/test-plugin', version: '1.2.0', main: 'index.js' }));
    await writeFile(join(pkgSrc, 'index.js'), 'export const ok = true;\n');
    const archive = join(root, 'example-test-plugin-1.2.0.tgz');
    expect(spawnSync('tar', ['-czf', archive, '-C', join(root, 'src'), 'package']).status).toBe(0);

    const pnpm = join(runtime, process.platform === 'win32' ? 'bin/pnpm.cmd' : 'bin/pnpm');
    await writeFile(join(runtime, 'bin/.electron-path'), runtimeNodeExecutable(runtime) + '\n');
    const env = { ...runtimeEnvironment(runtime), WORKA_TEST_NODE: '/untrusted/override' };
    const addRes = spawnSync(pnpm, ['add', `@example/test-plugin@file:${archive}`, '--save-exact'], { cwd: profile, env, encoding: 'utf8' });
    expect(addRes.status).toBe(0);
    const afterAdd = JSON.parse(await readFile(join(profile, 'package.json'), 'utf8'));
    expect(afterAdd.dependencies['@example/test-plugin']).toBe(`file:${archive}`);
    expect(JSON.parse(await readFile(join(profile, 'node_modules/@example/test-plugin/package.json'), 'utf8')).version).toBe('1.2.0');

    const rmRes = spawnSync(pnpm, ['remove', '@example/test-plugin'], { cwd: profile, env, encoding: 'utf8' });
    expect(rmRes.status).toBe(0);
    const afterRm = JSON.parse(await readFile(join(profile, 'package.json'), 'utf8'));
    expect(afterRm.dependencies['@example/test-plugin']).toBeUndefined();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('versioned runtime launchers resolve Electron via .electron-path without PATH fallback and strip ELECTRON_RUN_AS_NODE / NODE_PATH', async () => {
  if (process.platform === 'win32') return;
  const root = await mkdtemp(join(tmpdir(), 'worka-launchers-versioned-'));
  try {
    const versionedRuntime = join(root, 'runtimes/1.2.0');
    await mkdir(join(versionedRuntime, 'bin'), { recursive: true });
    await writeRuntimeLaunchers(versionedRuntime);
    const electronNode = runtimeNodeExecutable(versionedRuntime);

    // 1. Without .electron-path (and no /Applications/Worka.app fallback), launcher fails explicitly (exit 127) instead of using PATH node.
    const isolatedBin = join(versionedRuntime, 'bin/node');
    const rawContent = await readFile(isolatedBin, 'utf8');
    await writeFile(isolatedBin, rawContent.replace('/Applications/Worka.app/Contents/MacOS/Worka', '/nonexistent/Worka'));
    const failRes = spawnSync(isolatedBin, ['-e', 'console.log("should-not-run")'], {
      env: { PATH: '/usr/bin:/bin' },
      encoding: 'utf8',
    });
    expect(failRes.status).toBe(127);
    expect(failRes.stderr).toContain('Electron executable not found');

    // 2. With .electron-path recorded in <root>/runtimes/.electron-path, bin/node and bin/npm work even with empty PATH and strip ELECTRON_RUN_AS_NODE / NODE_PATH.
    await writeFile(join(root, 'runtimes/.electron-path'), electronNode + '\n');
    const nodeRes = spawnSync(isolatedBin, ['-e', 'console.log(JSON.stringify({ runAsNode: process.env.ELECTRON_RUN_AS_NODE ?? null, nodePath: process.env.NODE_PATH ?? null }))'], {
      env: { PATH: '/usr/bin:/bin', NODE_PATH: '/leaked/path' },
      encoding: 'utf8',
    });
    expect(nodeRes.status).toBe(0);
    expect(JSON.parse(nodeRes.stdout.trim())).toEqual({ runAsNode: null, nodePath: null });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});


test('runtime executable selection ignores an untrusted test-node override', async () => {
 const root = await mkdtemp(join(tmpdir(), 'worka-node-selection-'));
 const before = process.env.WORKA_TEST_NODE;
 try {
  await mkdir(join(root, 'bin'));
  const expected = runtimeNodeExecutable(root);
  process.env.WORKA_TEST_NODE = '/untrusted/override';
  expect(runtimeNodeExecutable(root)).toBe(expected);
  const { Host } = await import('../src/host');
  expect(new Host(root, root, root, root, () => {}).environment().WORKA_TEST_NODE).toBeUndefined();
 } finally { if (before === undefined) delete process.env.WORKA_TEST_NODE; else process.env.WORKA_TEST_NODE = before; await rm(root, { recursive: true, force: true }); }
});

test('Electron host shuts down through its normal signal handler when its desktop parent disappears', async () => {
 if (process.platform !== 'darwin') return;
 const root = await mkdtemp(join(tmpdir(), 'worka-host-parent-loss-'));
 try {
  await writeRuntimeLaunchers(root);
  const electron = resolve(import.meta.dir, '../node_modules/electron/dist/Electron.app/Contents/MacOS/Electron');
  const marker = join(root, 'host-stopped'), pidFile = join(root, 'host.pid');
  const host = join(root, 'host.cjs');
  await writeFile(host, `const fs=require('node:fs');fs.writeFileSync(process.argv[2],String(process.pid));process.on('SIGTERM',()=>{fs.writeFileSync(process.argv[3],String(process.env.WORKA_DESKTOP_PARENT_GUARD??'hidden'));process.exit(0)});process.send('ready');setInterval(()=>{},1000);`);
  const parent = `const {spawn}=require('node:child_process');const c=spawn(process.execPath,['--require',process.argv[1],process.argv[2],process.argv[3],process.argv[4]],{env:{...process.env,ELECTRON_RUN_AS_NODE:'1',WORKA_DESKTOP_PARENT_GUARD:'1'},stdio:['ignore','ignore','ignore','ipc']});c.on('message',()=>process.exit(0));`;
  const result = spawnSync(electron, ['-e', parent, join(root, 'bin/node-preload.cjs'), host, pidFile, marker], { env:{...process.env,ELECTRON_RUN_AS_NODE:'1'}, encoding:'utf8', timeout:15_000 });
  expect({status:result.status,error:result.stderr}).toEqual({status:0,error:''});
  const pid = Number(await readFile(pidFile, 'utf8'));
  let stopped = '';
  for (let i=0;i<100;i++) { stopped = await readFile(marker, 'utf8').catch(()=>''); if (stopped) break; await new Promise(done=>setTimeout(done,50)); }
  expect(stopped).toBe('hidden');
  for (let i=0;i<100;i++) { try { process.kill(pid,0); } catch { return; } await new Promise(done=>setTimeout(done,50)); }
  throw new Error('Host survived desktop parent loss');
 } finally { await rm(root,{recursive:true,force:true}); }
}, 30_000);


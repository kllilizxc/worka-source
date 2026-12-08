import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { access, copyFile, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { promisify } from 'node:util';
import { buildWindowsLauncher } from '../scripts/windows-launcher.mjs';

const run = promisify(execFile), native = process.platform === 'win32' && process.arch === 'x64';
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
async function put(root, path, bytes) { await mkdir(dirname(join(root, path)), { recursive: true }); await writeFile(join(root, path), bytes); }
async function eventually(check, message) {
  for (let attempt = 0; attempt < 200; attempt++) { if (await check()) return; await delay(50); }
  throw new Error(message);
}
const missing = path => access(path).then(() => false, error => { if (error.code !== 'ENOENT') throw error; return true; });
async function programs(root) {
  const launcher = await buildWindowsLauncher({ output: join(root, 'launcher/Worka.exe') });
  const second = await buildWindowsLauncher({ output: join(root, 'other-path/Worka.exe') });
  assert.deepEqual(await readFile(launcher), await readFile(second), 'unchanged launcher builds must be byte-identical for delta eligibility');
  const compiler = join(process.env.SystemRoot, 'Microsoft.NET/Framework64/v4.0.30319/csc.exe');
  const runtimes = {};
  for (const version of ['1.0.0', '1.0.1']) {
    const source = join(root, 'probe-' + version + '.cs'), output = join(root, version, 'Worka-runtime.exe');
    await mkdir(dirname(output));
    await writeFile(source, `using System; using System.IO; using System.Collections.Generic; using System.Web.Script.Serialization; using System.Threading;
      class Probe { static void Main(string[] args) {
        if(args.Length==5 && args[0]=="hold-decision") {
          var entry=System.Reflection.Assembly.LoadFrom(args[1]).GetType("WorkaLauncher");
          using((IDisposable)entry.GetMethod("Decision",System.Reflection.BindingFlags.Static|System.Reflection.BindingFlags.NonPublic).Invoke(null,new object[]{args[2],args[3]})) {
            File.WriteAllText(args[4]+".held","");
            for(int retry=0;retry<200 && !File.Exists(args[4]+".release");retry++) Thread.Sleep(50);
          }
          return;
        }
        string root=Environment.GetEnvironmentVariable("WORKA_DESKTOP_DATA_DIR"); if(root==null) return;
        File.AppendAllText(Path.Combine(root,"probe.log"),"${version}\\n");
        if(Environment.GetEnvironmentVariable("WORKA_PROBE_HOLD")=="1") { Thread.Sleep(60000); return; }
        var json=new JavaScriptSerializer(); string targetPath=Path.Combine(root,"probe-target.json");
        if(!File.Exists(targetPath)) return; var target=(Dictionary<string,object>)json.DeserializeObject(File.ReadAllText(targetPath));
        if((string)target["version"]!="${version}" || Environment.GetEnvironmentVariable("WORKA_PROBE_COMMIT")!="1") return;
        string runtime=Path.GetDirectoryName(System.Diagnostics.Process.GetCurrentProcess().MainModule.FileName);
        var release=(Dictionary<string,object>)json.DeserializeObject(File.ReadAllText(Path.Combine(runtime,"resources/runtime/release.json")));
        if((string)release["version"]!="${version}") return;
        var journal=new Dictionary<string,object>{{"kind","app"},{"roundId",target["roundId"]},{"started",true},{"plan",new Dictionary<string,object>{{"version","${version}"},{"edition","external"}}}};
        File.WriteAllText(Path.Combine(root,"worka-maintenance.json"),json.Serialize(journal));
        foreach(string mode in new[]{"--worka-commit","--worka-release"}) {
          var start=new System.Diagnostics.ProcessStartInfo(Path.Combine(runtime,"Worka.exe"),mode+" \\\""+root+"\\\" "+(string)target["roundId"]){UseShellExecute=false,CreateNoWindow=true};
          using(var helper=System.Diagnostics.Process.Start(start)){ if(!helper.WaitForExit(15000) || helper.ExitCode!=0) return; }
        }
      } }`);
    await run(compiler, ['/noconfig', '/nologo', '/target:exe', '/platform:x64', '/reference:System.dll', '/reference:System.Core.dll', '/reference:System.Web.Extensions.dll', '/out:' + output, source], { windowsHide: true });
    runtimes[version] = output;
  }
  return { launcher, runtimes };
}

async function fixture(parent, binaries, t) {
  const root = await mkdtemp(join(parent, 'round-')), install = join(root, 'custom install'), data = join(root, 'profile');
  await mkdir(data); const id = randomUUID(), guid = randomUUID(), transaction = join(install + '.worka-delta', id);
  const installKey = 'Software\\' + guid, uninstallKey = 'Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\' + guid;
  const reg = (...args) => run('reg.exe', [...args, '/reg:64'], { windowsHide: true });
  t.after(async () => {
    for (const key of [installKey, uninstallKey]) await reg('delete', 'HKCU\\' + key, '/f').catch(() => {});
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const common = {
    'Worka.exe': await readFile(binaries.launcher), 'Uninstall Worka.exe': Buffer.from('uninstaller fixture'),
    'resources/app.asar': Buffer.from('old app'), 'resources/installer-7zip/LICENSE.txt': Buffer.from('license'), 'resources/installer-7zip/COPYING': Buffer.from('copying'),
    'resources/runtime/node.exe': await readFile(binaries.runtimes['1.0.0']),
  };
  const before = { ...common, 'Worka-runtime.exe': await readFile(binaries.runtimes['1.0.0']),
    'resources/runtime/release.json': Buffer.from(JSON.stringify({ version: '1.0.0', edition: 'external' })), 'removed.txt': Buffer.from('original') };
  const after = { ...common, 'Worka-runtime.exe': await readFile(binaries.runtimes['1.0.1']),
    'resources/app.asar': Buffer.from('new app'), 'resources/runtime/release.json': Buffer.from(JSON.stringify({ version: '1.0.1', edition: 'external' })), 'added.txt': Buffer.from('new') };
  for (const [path, bytes] of Object.entries(before)) await put(install, path, bytes);
  const receipt = version => Buffer.from('\ufeff[Worka]\r\nFormat=1\r\nTarget=' + install + '\r\nInstallKey=' + installKey + '\r\nUninstallKey=' + uninstallKey + '\r\nUninstaller=Uninstall Worka.exe\r\nVersion=' + version + '\r\nEdition=external\r\n', 'utf16le');
  await put(install, '.worka-install.ini', receipt('1.0.0'));
  await reg('add', 'HKCU\\' + installKey, '/v', 'InstallLocation', '/t', 'REG_SZ', '/d', install, '/f');
  await reg('add', 'HKCU\\' + uninstallKey, '/v', 'UninstallString', '/t', 'REG_SZ', '/d', '"' + join(install, 'Uninstall Worka.exe') + '" /currentuser', '/f');
  await reg('add', 'HKCU\\' + uninstallKey, '/v', 'DisplayVersion', '/t', 'REG_SZ', '/d', '1.0.0', '/f');
  const files = values => Object.entries(values).map(([path, bytes]) => ({ path, sha256: hash(bytes), size: bytes.length }));
  let offset = 0; const operations = [];
  for (const path of [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()) {
    if (before[path] && after[path] && before[path].equals(after[path])) continue;
    operations.push({ path, oldSha256: before[path] ? hash(before[path]) : null, sha256: after[path] ? hash(after[path]) : null,
      size: after[path]?.length ?? 0, ...(after[path] ? { offset } : {}) });
    if (after[path]) { await put(transaction, 'candidate/' + path, after[path]); offset += after[path].length; }
  }
  const manifest = { format: 1, platform: 'win32', arch: 'x64', edition: 'external', baselineVersion: '1.0.0', version: '1.0.1', tag: 'v1.0.1', backupFormat: 2,
    launcher: files(before).find(file => file.path === 'Worka.exe'), baselineFiles: files(before), files: files(after), operations,
    payload: { asset: 'Worka-1.0.0-to-1.0.1-external-win-x64.delta.bin', sha256: hash(Buffer.concat(operations.filter(op => op.sha256).map(op => after[op.path]))), size: offset } };
  const state = phase => ({ format: 1, roundId: id, installDir: install, root: data, version: '1.0.1', edition: 'external', state: phase });
  await put(transaction, 'plan.json', JSON.stringify({ format: 1, roundId: id, installDir: install, root: data, parentPid: 2147483647, manifest }));
  await put(transaction, 'state.json', JSON.stringify(state('prepared')));
  await put(data, 'probe-target.json', JSON.stringify({ roundId: id, version: '1.0.1' }));
  const snapshot = { install: {}, uninstall: {} };
  for (const name of ['InstallLocation', 'KeepShortcuts', 'ShortcutName', 'MenuDirectory']) snapshot.install[name] = name === 'InstallLocation' ? { kind: 'String', value: install } : null;
  for (const name of ['DisplayName', 'DisplayVersion', 'UninstallString', 'QuietUninstallString', 'DisplayIcon', 'Publisher', 'Comments', 'NoModify', 'NoRepair', 'EstimatedSize'])
    snapshot.uninstall[name] = name === 'DisplayVersion' ? { kind: 'String', value: '1.0.0' } : name === 'UninstallString' ? { kind: 'String', value: '"' + join(install, 'Uninstall Worka.exe') + '" /currentuser' } : null;
  async function interrupted(phase, onlyFirstOld = false) {
    await put(transaction, 'registry.json', JSON.stringify(snapshot)); await put(transaction, 'previous-receipt.ini', receipt('1.0.0'));
    for (const operation of operations) {
      if (onlyFirstOld && operation.path !== 'Worka-runtime.exe') continue;
      if (operation.oldSha256) { await mkdir(dirname(join(transaction, 'previous', operation.path)), { recursive: true }); await rename(join(install, operation.path), join(transaction, 'previous', operation.path)); }
      if (!onlyFirstOld && operation.sha256) { await mkdir(dirname(join(install, operation.path)), { recursive: true }); await rename(join(transaction, 'candidate', operation.path), join(install, operation.path)); }
    }
    if (!onlyFirstOld) {
      await put(install, '.worka-install.ini', receipt('1.0.1'));
      await reg('add', 'HKCU\\' + uninstallKey, '/v', 'DisplayVersion', '/t', 'REG_SZ', '/d', '1.0.1', '/f');
    }
    await put(transaction, 'state.json', JSON.stringify(state(phase)));
  }
  const launch = (args = [], commit = false) => run(join(install, 'Worka.exe'), args, { windowsHide: true, timeout: 30_000,
    env: { ...process.env, WORKA_DESKTOP_DATA_DIR: data, WORKA_PROBE_COMMIT: commit ? '1' : '0', WORKA_PROBE_HOLD: undefined } });
  async function check(values, version) {
    for (const [path, bytes] of Object.entries(values)) assert.deepEqual(await readFile(join(install, path)), bytes, path);
    for (const path of Object.keys(version === '1.0.0' ? after : before)) if (!values[path]) assert.ok(await missing(join(install, path)), path);
    assert.ok((await reg('query', 'HKCU\\' + uninstallKey, '/v', 'DisplayVersion')).stdout.trimEnd().endsWith(' ' + version));
    await eventually(async () => (await readFile(join(data, 'probe.log'), 'utf8').catch(() => '')).includes(version), 'expected recovered runtime did not launch');
  }
  return { root, install, data, id, transaction, guid, installKey, uninstallKey, reg, before, after, state, receipt, interrupted, launch, check };
}

test('native independent recovery compiles deterministically, applies, and survives every persisted file-switch state', { skip: !native, timeout: 240_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'worka-native-update-')); t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const binaries = await programs(root);
  for (const phase of ['success', 'preflight-failed', 'applying', 'installed', 'started', 'rolling-back', 'committed-cleanup', 'concurrent-decision']) {
    await t.test(phase, async s => {
      const f = await fixture(root, binaries, s);
      if (phase === 'success') {
        await f.launch(['--worka-apply', f.id], true); await f.check(f.after, '1.0.1'); assert.ok(await missing(f.transaction));
      } else if (phase === 'preflight-failed') {
        await put(f.transaction, 'candidate/Worka-runtime.exe', 'corrupt candidate');
        await assert.rejects(f.launch(['--worka-apply', f.id], true), error => error.code === 2);
        await f.check(f.before, '1.0.0');
      } else if (phase === 'committed-cleanup') {
        await f.interrupted('started');
        await put(f.data, 'update-rounds/' + f.id + '.commit.json', JSON.stringify({ format: 1, roundId: f.id, version: '1.0.1', edition: 'external', releasedAt: Date.now() }));
        await rm(join(f.transaction, 'plan.json')); // crash during committed cleanup
        await f.launch(); await f.check(f.after, '1.0.1'); assert.ok(await missing(f.transaction));
      } else if (phase === 'concurrent-decision') {
        await f.interrupted('started');
        await put(f.data, 'worka-maintenance.json', JSON.stringify({ kind: 'app', roundId: f.id, started: true, commitFormat: 1, plan: { version: '1.0.1', edition: 'external' } }));
        const signal = join(f.root, 'decision');
        const holder = run(binaries.runtimes['1.0.0'], ['hold-decision', join(f.install, 'Worka.exe'), f.data, f.id, signal], { windowsHide: true, timeout: 15_000 });
        await eventually(async () => !await missing(signal + '.held'), 'decision test lock was not acquired');
        const writer = f.launch(['--worka-commit', f.data, f.id]).then(() => 0, error => error.code);
        const recovery = f.launch();
        await delay(100); await writeFile(signal + '.release', '');
        await holder; await recovery;
        const committed = !await missing(join(f.data, 'update-rounds', f.id + '.commit.json'));
        assert.equal(await writer, committed ? 0 : 2);
        await f.check(committed ? f.after : f.before, committed ? '1.0.1' : '1.0.0');
      } else {
        await f.interrupted(phase, phase === 'applying');
        if (phase === 'installed') { await f.launch([], true); await f.check(f.after, '1.0.1'); }
        else {
          if (phase === 'started') {
            // An orphaned host must stop even after its Electron parent vanished.
            const child = spawn(join(f.install, 'resources/runtime/node.exe'), [], { windowsHide: true, env: { ...process.env, WORKA_DESKTOP_DATA_DIR: f.data, WORKA_PROBE_HOLD: '1' } });
            await once(child, 'spawn'); const stopped = once(child, 'exit');
            await put(f.data, 'dsh/workbench/updates/runtime.json', JSON.stringify({ pid: child.pid }));
            await f.launch(); await stopped;
          } else await f.launch();
          await f.check(f.before, '1.0.0'); await f.launch(); await f.check(f.before, '1.0.0');
          assert.equal(JSON.parse(await readFile(join(f.transaction, 'state.json'), 'utf8')).state, 'rolled-back');
        }
      }
    });
  }
});

test('real full NSIS handoff uses the standalone verifier and defers cleanup until committed startup', { skip: !native, timeout: 240_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'worka-native-full-')); t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const binaries = await programs(root), { build } = await import('electron-builder');
  const { windowsInstallerOptions } = await import('../scripts/windows-installer.mjs');
  const desktop = JSON.parse(await readFile(resolve(import.meta.dirname, '../package.json'), 'utf8'));
  const install = join(root, 'custom installation'), data = join(root, 'profile'), guid = randomUUID(), id = randomUUID(); await mkdir(data);
  const keys = ['HKCU\\Software\\' + guid, 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\' + guid];
  t.after(async () => { for (const key of keys) await run('reg.exe', ['delete', key, '/f', '/reg:64']).catch(() => {}); });
  async function make(version) {
    const project = join(root, 'installer-' + version), payload = join(project, 'payload');
    await mkdir(payload, { recursive: true });
    await copyFile(binaries.launcher, join(payload, 'Worka.exe')); await copyFile(binaries.runtimes[version], join(payload, 'Worka-runtime.exe'));
    await put(payload, 'resources/runtime/release.json', JSON.stringify({ version, edition: 'external' })); await put(payload, 'resources/app.asar', version);
    await put(project, 'package.json', JSON.stringify({ name: 'worka-probe-' + guid, version, description: 'Native update recovery fixture', author: 'Worka' }));
    await build({ projectDir: project, prepackaged: payload, win: ['nsis'], x64: true, publish: 'never', ...windowsInstallerOptions(),
      config: { productName: 'Worka', appId: 'org.worka.probe.' + guid, electronVersion: desktop.devDependencies.electron, directories: { output: 'out' },
        artifactName: 'installer.exe', publish: null, nsis: { ...desktop.build.nsis, guid, include: resolve(import.meta.dirname, '../scripts/nsis/worka-installer.nsh'), createDesktopShortcut: false, createStartMenuShortcut: false } } });
    return join(project, 'out/installer.exe');
  }
  const first = await make('1.0.0'), next = await make('1.0.1');
  const installWith = (path, env = {}) => run(path, ['/S', '/currentuser', '/D=' + install], { windowsVerbatimArguments: true, windowsHide: true, timeout: 60_000, env: { ...process.env, ...env } });
  await installWith(first);
  await put(data, 'probe-target.json', JSON.stringify({ roundId: id, version: '1.0.1' }));
  await installWith(next, { WORKA_UPDATE_ROUND_ID: id, WORKA_UPDATE_DATA_ROOT: data, WORKA_PROBE_COMMIT: '1' });
  await eventually(async () => !await missing(join(data, 'update-rounds', id + '.commit.json')), 'full update candidate never committed');
  await eventually(() => missing(join(install + '.worka-setup', 'previous')), 'full update did not clean after successful startup');
  assert.equal(JSON.parse(await readFile(join(install, 'resources/runtime/release.json'), 'utf8')).version, '1.0.1');
  assert.ok((await run('reg.exe', ['query', keys[1], '/v', 'DisplayVersion', '/reg:64'])).stdout.trimEnd().endsWith(' 1.0.1'));
  await eventually(async () => (await readFile(join(data, 'probe.log'), 'utf8')).includes('1.0.1'), 'new runtime was not launched');
  await delay(200);
  await run(join(install, 'Uninstall Worka.exe'), ['/S', '/currentuser', '_?=' + install], { windowsVerbatimArguments: true, windowsHide: true, timeout: 30_000 });
  assert.ok(await missing(join(install, 'Worka-runtime.exe')), 'registered uninstaller removed the actual runtime');
});

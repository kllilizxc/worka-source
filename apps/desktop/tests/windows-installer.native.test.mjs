import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { access, copyFile, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

const run = promisify(execFile);
const desktopDir = resolve(import.meta.dirname, '..');

test('real 7z installer replaces the stock install, survives failure, and retains the profile', {
  skip: process.platform !== 'win32' || process.arch !== 'x64',
  timeout: 480_000,
}, async t => {
  const { build } = await import('electron-builder');
  const { windowsInstallerOptions } = await import('../scripts/windows-installer.mjs');
  const desktop = JSON.parse(await readFile(join(desktopDir, 'package.json'), 'utf8'));
  const root = await mkdtemp(join(tmpdir(), 'worka-installer-'));
  const guid = randomUUID();
  const name = 'WorkaProbe-' + guid;
  let install = join(root, 'installed app', name);
  const profile = join(process.env.APPDATA, name);
  const note = join(profile, 'workspace', 'note.json');
  const saved = Buffer.from(JSON.stringify({ id: guid, body: 'retain this note' }));
  const arpKey = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\' + guid;
  const installKey = 'HKCU\\Software\\' + guid;
  const reg = (...args) => run('reg.exe', [...args, '/reg:64']);
  t.after(async () => {
    // All paths and keys are unique to this run, including after an interrupted install.
    for (const key of [arpKey, installKey]) await reg('delete', key, '/f').catch(() => {});
    for (const dir of [profile, join(process.env.LOCALAPPDATA, name.toLowerCase() + '-updater'), root]) {
      await rm(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  });

  // Use a real, tiny PE instead of shipping Electron. electron-builder still produces its
  // normal uninstaller, CompressTo7z payload, registry keys and assisted NSIS installer.
  async function make(version, { stock = false, omitAsar = false } = {}) {
    const project = join(root, version), payload = join(project, 'payload');
    await mkdir(join(payload, 'resources', 'runtime'), { recursive: true });
    await copyFile(join(process.env.SystemRoot, 'System32', 'where.exe'), join(payload, name + '.exe'));
    await writeFile(join(payload, 'resources', 'runtime', 'release.json'), JSON.stringify({ version }));
    await writeFile(join(payload, 'resources', 'demo.mp4'), 'media ' + version);
    if (!omitAsar) await writeFile(join(payload, 'resources', 'app.asar'), 'fixture ' + version);
    await writeFile(join(payload, 'only-' + version), version);
    await writeFile(join(project, 'package.json'), JSON.stringify({
      name: name.toLowerCase(), version, description: 'Worka installer test', author: 'Worka',
    }));
    const nsis = { ...desktop.build.nsis, guid, createDesktopShortcut: false, createStartMenuShortcut: false };
    if (stock) {
      delete nsis.include;
      delete nsis.preCompressedFileExtensions;
    } else {
      assert.ok(nsis.include, 'exercise the configured Worka installer');
      nsis.include = resolve(desktopDir, nsis.include);
    }
    await build({ projectDir: project, prepackaged: payload, win: ['nsis'], x64: true, publish: 'never',
      ...(stock ? {} : windowsInstallerOptions()),
      config: { productName: name, appId: 'org.worka.probe.' + guid, electronVersion: desktop.devDependencies.electron,
        directories: { output: 'out' }, artifactName: 'WorkaProbe-installer.exe', publish: null, nsis } });
    return join(project, 'out', 'WorkaProbe-installer.exe');
  }

  // NSIS requires /D= and _?= to be the final, unquoted command-line argument,
  // including directories with spaces. A hung silent dialog must fail the test.
  const silent = (exe, args, env = process.env) => run(exe, ['/S', '/currentuser', ...args], {
    windowsVerbatimArguments: true, timeout: 60_000, windowsHide: true, env,
  });
  const installWith = exe => silent(exe, ['/D=' + install]);
  async function check(version) {
    const runtime = JSON.parse(await readFile(join(install, 'resources', 'runtime', 'release.json'), 'utf8'));
    assert.equal(runtime.version, version);
    assert.equal(await readFile(join(install, 'only-' + version), 'utf8'), version);
    assert.equal(await readFile(join(install, 'resources', 'app.asar'), 'utf8'), 'fixture ' + version);
    assert.equal(await readFile(join(install, 'resources', 'demo.mp4'), 'utf8'), 'media ' + version);
    assert.deepEqual(await readFile(note), saved);
    const { stdout } = await reg('query', arpKey, '/v', 'DisplayVersion');
    assert.ok(stdout.trimEnd().endsWith(' ' + version), stdout);
    const location = await reg('query', installKey, '/v', 'InstallLocation');
    assert.ok(location.stdout.trimEnd().endsWith(' ' + install), location.stdout);
    await run(join(install, name + '.exe'), ['where.exe']);
  }
  const mustFail = error => error.code === 2 && !error.killed;

  // Refuse an actual registry write after the candidate has replaced the old directory.
  // Open the disposable key with WRITE_DAC so cleanup still works under the denial.
  function denyRegistration(deny) {
    return run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', [
      "$ErrorActionPreference = 'Stop'",
      "$rights = [Security.AccessControl.RegistryRights]'ReadPermissions,ChangePermissions'",
      `$key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('${arpKey.slice(5)}', [Microsoft.Win32.RegistryKeyPermissionCheck]::ReadWriteSubTree, $rights)`,
      "$acl = $key.GetAccessControl()",
      "$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User",
      "$rule = [Security.AccessControl.RegistryAccessRule]::new($sid, 'SetValue', 'Deny')",
      deny ? "$acl.AddAccessRule($rule)" : "$acl.RemoveAccessRuleSpecific($rule)",
      "$key.SetAccessControl($acl)", "$key.Dispose()",
    ].join('; ')]);
  }

  const old = await make('1.0.0', { stock: true });
  const next = await make('2.0.0');
  const broken = await make('3.0.0', { omitAsar: true });
  await mkdir(join(profile, 'workspace'), { recursive: true });
  await writeFile(note, saved);
  await mkdir(join(root, 'installed app'));
  const unrelated = join(root, 'unrelated app', name);
  await mkdir(unrelated, { recursive: true });
  await writeFile(join(unrelated, 'keep.txt'), saved);
  await assert.rejects(silent(next, ['/D=' + unrelated]), mustFail);
  assert.deepEqual(await readFile(join(unrelated, 'keep.txt')), saved);
  await installWith(old);
  await check('1.0.0');
  const customProfile = join(install, 'my-data');
  await mkdir(customProfile);
  await writeFile(join(customProfile, 'note.json'), saved);
  await assert.rejects(silent(next, ['/D=' + install], { ...process.env, WORKA_DESKTOP_DATA_DIR: customProfile }), mustFail);
  const alias = join(root, 'profile-alias');
  await symlink(customProfile, alias, 'junction');
  await assert.rejects(silent(next, ['/D=' + install], { ...process.env, WORKA_DESKTOP_DATA_DIR: alias }), mustFail);
  assert.deepEqual(await readFile(join(customProfile, 'note.json')), saved);
  await check('1.0.0');
  await rm(customProfile, { recursive: true });

  // On Windows a live process holds its current directory against rename/deletion.
  const lock = spawn(process.execPath, ['-e', "process.stdout.write('locked\\n'); process.stdin.resume()"], {
    cwd: install, stdio: ['pipe', 'pipe', 'inherit'],
  });
  const exited = once(lock, 'close');
  try {
    await Promise.race([once(lock.stdout, 'data'), exited.then(() => { throw new Error('Lock process exited early'); })]);
    await assert.rejects(installWith(next), mustFail);
    await check('1.0.0');
  } finally {
    lock.stdin.end();
    await exited;
  }
  // Recreate the on-disk state left if the machine stops between the two renames.
  // A bad candidate must still leave the last registered version usable on retry.
  const transaction = install + '.worka-setup';
  await mkdir(transaction);
  const journal = '\ufeff[Worka]\r\nTarget=' + install + '\r\n';
  await writeFile(join(transaction, 'owner.ini'), journal + 'Committed=1\r\n', 'utf16le');
  const marker = join(install, '.worka-setup.ini');
  await writeFile(marker, journal, 'utf16le');
  await assert.rejects(installWith(broken), mustFail);
  await check('1.0.0');
  await assert.rejects(access(marker), { code: 'ENOENT' });
  await mkdir(transaction);
  await writeFile(join(transaction, 'owner.ini'), journal, 'utf16le');
  await rename(install, join(transaction, 'previous'));
  await assert.rejects(installWith(broken), mustFail);
  await check('1.0.0');
  const registrySnapshot = () => Promise.all([arpKey, installKey].map(async key => {
    const { stdout } = await reg('query', key, '/s');
    return stdout.split(/\r?\n/).filter(Boolean).sort(); // ignore enumeration order only
  }));
  const originalRegistration = await registrySnapshot();
  await denyRegistration(true);
  try {
    await assert.rejects(installWith(next), mustFail);
    await check('1.0.0');
  } finally {
    await denyRegistration(false);
  }
  assert.deepEqual(await registrySnapshot(), originalRegistration);
  // Cleaning the old app tree must unlink this junction without touching the profile.
  await symlink(profile, join(install, 'profile-link'), 'junction');
  await installWith(next);
  await check('2.0.0');
  await assert.rejects(access(join(install, 'only-1.0.0')), { code: 'ENOENT' });
  await assert.rejects(installWith(broken), mustFail);
  await check('2.0.0');

  const oldInstall = install;
  const relocated = join(root, 'moved app', name);
  await mkdir(join(root, 'moved app'));
  await assert.rejects(silent(broken, ['/D=' + relocated]), mustFail);
  await check('2.0.0');
  await silent(next, ['/D=' + relocated]);
  install = relocated;
  await check('2.0.0');
  await assert.rejects(access(join(oldInstall, name + '.exe')), { code: 'ENOENT' });

  // Copy it out and pass _?= to wait for the uninstaller itself rather than its launcher.
  const uninstall = join(root, 'uninstall.exe');
  await copyFile(join(install, 'Uninstall ' + name + '.exe'), uninstall);
  await silent(uninstall, ['_?=' + install]);
  await assert.rejects(access(join(install, name + '.exe')), { code: 'ENOENT' });
  await assert.rejects(reg('query', arpKey), error => error.code === 1);
  assert.deepEqual(await readFile(note), saved);
  await installWith(next);
  await check('2.0.0'); // clean install by the new installer
});

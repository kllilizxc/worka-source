import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { buildDesktopApp } from '../../../scripts/build-desktop-app.mjs';

async function put(root, path, contents = '') {
  const destination = join(root, path);
  await mkdir(dirname(destination), { recursive: true });
  await writeFile(destination, contents);
}

async function checkout(t) {
  const root = await mkdtemp(join(tmpdir(), 'worka desktop build '));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

function setEnv(t, key, value) {
  const previous = process.env[key];
  process.env[key] = value;
  t.after(() => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  });
}

// A dry run must also work on a machine other than the build target.
test('clean external build plan on Linux does not install or create output', async t => {
  const root = await checkout(t);
  await buildDesktopApp(['--platform', 'win32', '--dry-run'], {
    root, platform: 'linux', arch: 'x64', run() { assert.fail('dry run spawned a command'); },
  });
  assert.deepEqual(await readdir(root), []);
});

test('unsupported host, incompatible target and invalid options stop before installing', async t => {
  const root = await checkout(t);
  const options = { root, platform: 'darwin', arch: 'arm64', run() { assert.fail('preflight spawned a command'); } };
  await assert.rejects(buildDesktopApp([], { ...options, platform: 'linux', arch: 'x64' }), /native|platform|host/i);
  await assert.rejects(buildDesktopApp(['--platform', 'win32'], options), /native|platform|host/i);
  await assert.rejects(buildDesktopApp(['--unknown'], options), /unknown|option/i);
  assert.deepEqual(await readdir(root), []);
});

async function nativeBuilder(t, platform) {
  const root = await checkout(t);
  const desktop = join(root, 'apps/desktop');
  const electron = '44.4.3';
  await put(root, 'package.json', JSON.stringify({ workspaces: ['sdk/*'] }));
  await put(root, 'bun.lock', '{}');
  await put(desktop, 'package.json', JSON.stringify({ devDependencies: { electron } }));
  await put(desktop, 'package-lock.json', '{}');
  const binary = platform === 'win32' ? 'electron.exe' : 'Electron.app/Contents/MacOS/Electron';
  const events = [];
  const releases = [];
  const state = { interruptNpm: false, bunVersion: '1.4.4', workspaceLinkFailure: false, unexpectedRootFailure: false };
  const managedBun = join(root, 'managed bun', platform === 'win32' ? 'bun.exe' : 'bun');
  const npmCli = join(desktop, 'npm-cli.js');
  async function run(command, args, { cwd, env }) {
    if ((command === 'bun' || command === managedBun) && args.includes('--version')) return command === managedBun ? '1.4.4' : state.bunVersion;
    const npm = platform === 'win32' ? command === process.execPath && args[0] === npmCli : command === 'npm';
    if (npm && args.join(' ').includes('--version')) {
      if (state.useNativeNpm) return execFileSync(command, args, { cwd, encoding: 'utf8' });
      return '11.11.0';
    }
    if ((command === 'bun' || command === managedBun) && args.includes('--frozen-lockfile')) {
      assert.equal(cwd, root);
      assert.deepEqual(args, platform === 'win32'
        ? ['install', '--frozen-lockfile', '--linker', 'hoisted', '--backend', 'copyfile']
        : ['install', '--frozen-lockfile']);
      events.push('root install');
      for (const name of ['semver', 'typescript']) await put(root, `node_modules/${name}/package.json`, '{}');
      if (state.workspaceLinkFailure) return { error: new Error('workspace link failure'), output: [
        'EINVAL: failed linking dependency/workspace to node_modules for package @realiz3r/worka-react',
        'EINVAL: failed linking dependency/workspace to node_modules for package @realiz3r/worka-react',
        'Failed to install 2 packages',
      ].join('\n') };
      if (state.unexpectedRootFailure) return { error: new Error('simulated root install failure'), output: [
        'ENOENT: failed copying files from cache to destination for package typescript',
        'Failed to install 1 packages',
      ].join('\n') };
    } else if (npm && /\bci\b/.test(args.join(' '))) {
      assert.equal(cwd, desktop);
      events.push('desktop install');
      if (state.useNativeNpm) assert.match(execFileSync(command, args, { cwd, encoding: 'utf8' }), /^ci --include=dev --no-audit --no-fund/m);
      if (state.interruptNpm) throw new Error('simulated installation failure');
      for (const name of ['electron-builder', 'electron']) await put(desktop, `node_modules/${name}/package.json`, JSON.stringify({ version: electron }));
    } else if (command === process.execPath && args.some(arg => arg.endsWith('install.js'))) {
      assert.equal(cwd, desktop);
      events.push('electron install');
      await put(desktop, 'node_modules/electron/path.txt', binary);
      await put(desktop, 'node_modules/electron/dist/version', electron);
      await put(desktop, `node_modules/electron/dist/${binary}`);
    } else if ((command === 'bun' || command === managedBun) && args.includes('app') && args.includes('scripts/release.ts')) {
      assert.equal(cwd, root);
      assert.equal(env.WORKA_DESKTOP_PLATFORM, platform);
      if (state.bunVersion !== '1.4.4') assert.equal(command, managedBun);
      events.push('build');
      releases.push(args.slice(args.indexOf('app') + 1));
    } else {
      assert.fail(`Unexpected subprocess: ${command} ${args.join(' ')}`);
    }
  }
  const build = (args = []) => buildDesktopApp(args, { root, platform, arch: platform === 'win32' ? 'x64' : 'arm64', run, npmCli,
    prepareBun: async () => { events.push('managed Bun'); return { binary: managedBun, cleanup: async () => { events.push('cleanup Bun'); } }; },
  });
  return { root, desktop, binary, events, releases, state, build };
}

test('an old Bun is replaced throughout the build and cleaned up', async t => {
  const f = await nativeBuilder(t, 'darwin');
  f.state.bunVersion = '1.3.11';
  await f.build();
  assert.deepEqual(f.events, ['managed Bun', 'root install', 'desktop install', 'electron install', 'build', 'cleanup Bun']);
});

for (const platform of ['darwin', 'win32']) {
  test(`one command prepares a clean ${platform} checkout and reuses it across editions`, async t => {
    const f = await nativeBuilder(t, platform);
    const privateDir = await checkout(t);
    await put(privateDir, 'release.json', '{}');
    setEnv(t, 'WORKA_RELEASE_CONFIG', join(privateDir, 'release.json'));
    setEnv(t, 'WORKA_DESKTOP_PLATFORM', platform === 'win32' ? 'darwin' : 'win32');
    await f.build();
    assert.deepEqual(f.events, ['root install', 'desktop install', 'electron install', 'build']);
    f.events.length = 0;
    await f.build(['--edition', 'internal']);
    assert.deepEqual(f.events, ['build']);
    assert.deepEqual(f.releases, [[], ['--edition', 'internal']]);
  });
}

test('Windows copies workspace packages only when their links are the sole install failure', async t => {
  const f = await nativeBuilder(t, 'win32');
  await put(f.root, 'package.json', JSON.stringify({ workspaces: ['sdk/*'], devDependencies: { '@dsh-workbench/react': 'file:./sdk/react' } }));
  await put(f.root, 'sdk/react/package.json', JSON.stringify({ name: '@realiz3r/worka-react' }));
  await put(f.root, 'sdk/react/src/index.ts', 'export const source = true;');
  await put(f.root, 'sdk/react/node_modules/ignored/index.ts', 'not copied');
  f.state.workspaceLinkFailure = true;
  await f.build();
  const installed = join(f.root, 'node_modules/@realiz3r/worka-react');
  assert.equal((await lstat(installed)).isSymbolicLink(), false);
  assert.equal(await readFile(join(installed, 'src/index.ts'), 'utf8'), 'export const source = true;');
  assert.equal(await readFile(join(f.root, 'node_modules/@dsh-workbench/react/src/index.ts'), 'utf8'), 'export const source = true;');
  await assert.rejects(readFile(join(installed, 'node_modules/ignored/index.ts')), { code: 'ENOENT' });
  assert.deepEqual(f.events, ['root install', 'desktop install', 'electron install', 'build']);
});

test('Windows does not hide external dependency installation failures', async t => {
  const f = await nativeBuilder(t, 'win32');
  f.state.unexpectedRootFailure = true;
  await assert.rejects(f.build(), /simulated root install failure/);
  assert.deepEqual(f.events, ['root install']);
});

test('an interrupted desktop install recovers on retry and only changed locks reinstall', async t => {
  const f = await nativeBuilder(t, 'darwin');
  f.state.interruptNpm = true;
  await assert.rejects(f.build(), /simulated installation failure/);
  assert.deepEqual(f.events, ['root install', 'desktop install']);
  f.state.interruptNpm = false;
  f.events.length = 0;
  await f.build();
  assert.deepEqual(f.events, ['desktop install', 'electron install', 'build']);
  f.events.length = 0;
  await put(f.root, 'bun.lock', '{"lockfileVersion": 1}');
  await f.build();
  assert.deepEqual(f.events, ['root install', 'build']);
});

test('another process cannot start a build in the same checkout until the owner exits', { timeout: 15_000 }, async t => {
  const f = await nativeBuilder(t, 'darwin');
  const entry = new URL('../../../scripts/build-desktop-app.mjs', import.meta.url).href;
  const script = `
    import { buildDesktopApp } from ${JSON.stringify(entry)};
    await buildDesktopApp([], { root: process.argv[1], platform: 'darwin', arch: 'arm64', run() {
      process.send('building');
      return new Promise(resolve => process.once('message', resolve));
    } });
  `;
  const owner = spawn('node', ['--input-type=module', '-e', script, f.root], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const exited = once(owner, 'exit');
  try {
    const [message] = await Promise.race([once(owner, 'message'), exited]);
    assert.equal(message, 'building');
    await assert.rejects(f.build(), /another Desktop build/i);
    assert.deepEqual(f.events, []);
  } finally {
    owner.kill('SIGKILL');
    await exited;
  }
  await f.build();
  assert.deepEqual(f.events, ['root install', 'desktop install', 'electron install', 'build']);
});

test('missing Electron and root packages cannot pass a matching cache stamp', async t => {
  const f = await nativeBuilder(t, 'win32');
  await f.build();
  f.events.length = 0;
  await rm(join(f.root, 'node_modules/semver/package.json'));
  await rm(join(f.desktop, 'node_modules/electron/dist', f.binary));
  await f.build();
  assert.deepEqual(f.events, ['root install', 'electron install', 'build']);
});

test('workspace manifest changes invalidate only Bun dependencies; a warm dry run validates inputs', async t => {
  const f = await nativeBuilder(t, 'darwin');
  const sdkManifest = 'sdk/example/package.json';
  await put(f.root, sdkManifest, '{"name":"example"}');
  await f.build();
  f.events.length = 0;
  await put(f.root, sdkManifest, '{"name":"example","version":"2.0.0"}');
  await f.build();
  assert.deepEqual(f.events, ['root install', 'build']);
  const args = ['--dry-run', '--edition', 'internal', '--config', join(f.root, 'local only.json')];
  f.events.length = 0;
  await f.build(args);
  assert.deepEqual(f.events, ['build']);
  assert.deepEqual(f.releases.at(-1), args);
});

test('an unprovisioned internal machine stops before downloading dependencies', async t => {
  const f = await nativeBuilder(t, 'win32');
  setEnv(t, 'WORKA_RELEASE_CONFIG', join(f.root, 'no-profile.json'));
  await assert.rejects(f.build(['--edition', 'internal']), /config|profile|配置|no-profile/i);
  assert.deepEqual(f.events, []);
});

test('Windows can launch the npm CLI with a checkout path containing spaces', { skip: process.platform !== 'win32' }, async t => {
  const f = await nativeBuilder(t, 'win32');
  f.state.useNativeNpm = true;
  await put(f.desktop, 'npm-cli.js', 'if (process.argv[2] === "--version") console.log("11.11.0"); else console.log(process.argv.slice(2).join(" "));');
  await f.build();
  assert.deepEqual(f.events, ['root install', 'desktop install', 'electron install', 'build']);
});

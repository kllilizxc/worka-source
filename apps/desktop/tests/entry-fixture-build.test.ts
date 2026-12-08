import { afterAll, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, readdir, readlink, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { Script } from 'node:vm';
import { buildEntryFixtureApp, entryFixtureBootstrap, entryFixtureTransforms, fixtureOrigins, fixtureRequestAllowed, transformEntryFixtureSource } from './entry-fixture-build';

const repository = resolve(import.meta.dir, '../../..');
const workspaceId = '01234567-1234-5678-9abc-0123456789ab';
const portal = 'http://cloud.worka-fixture.localhost:45123';
const workspace = `http://${workspaceId}.workspaces.worka-fixture.localhost:45123`;
const name = 'Worka Entry QA 01234567-1234-5678-9abc-0123456789ab';
const transforms = entryFixtureTransforms(portal, workspace, name);
const temporaries: string[] = [];
async function temporary() { const path = await mkdtemp(resolve(tmpdir(), 'worka-entry-build-test-')); temporaries.push(path); return path; }
const hash = (contents: Uint8Array) => createHash('sha256').update(contents).digest('hex');
afterAll(async () => { for (const path of temporaries) await rm(path, { recursive: true, force: true }); });

test('fixture build admits only exact fixed, same-port loopback origins', () => {
  expect(fixtureOrigins(portal, workspace)).toEqual({ portalOrigin: portal, workspaceOrigin: workspace });
  for (const origin of [portal + '/', portal + '?x=1', portal.replace('http:', 'https:'), portal.replace('45123', '57081'), portal.replace('45123', '80'), portal.replace('cloud.', 'other.'), portal.replace('localhost', 'example.com'), portal.replace('://', '://user:pass@')]) {
    expect(() => fixtureOrigins(origin, workspace)).toThrow();
  }
  for (const origin of [workspace.replace('45123', '45124'), workspace.replace(workspaceId, 'not-a-uuid'), workspace + '/', workspace.replace('localhost', 'localhost.evil.test'), portal]) {
    expect(() => fixtureOrigins(portal, origin)).toThrow();
  }
});

test('all four source anchors are exact-count, fail-closed and leave unrelated HTTPS checks intact', async () => {
  expect(transforms).toHaveLength(4);
  for (const file of new Set(transforms.map(row => row.file))) {
    const source = await readFile(resolve(repository, file), 'utf8');
    const changed = transformEntryFixtureSource(file, source, transforms);
    for (const transform of transforms.filter(row => row.file === file)) {
      expect(source.split(transform.before)).toHaveLength(2);
      expect(changed).toContain(transform.after);
      expect(() => transformEntryFixtureSource(file, source.replace(transform.before, ''), transforms)).toThrow('found 0');
      expect(() => transformEntryFixtureSource(file, source + '\n' + transform.before, transforms)).toThrow('found 2');
    }
    if (file.endsWith('worka-source-contract.ts')) expect(changed).toContain("if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/pair'");
    if (file.endsWith('owner-directory.ts')) {
      expect(changed).toContain("if (url.origin !== value || url.protocol !== 'https:' || url.username || url.password)");
      expect(changed).toContain('row.id !== `cloud-${uuid}`');
      expect(changed).toContain("entry.searchParams.getAll('workspace').length !== 1");
      expect(changed).toContain("entry.pathname !== '/enter'");
    }
  }
});

test('request policy requires the actual isolated host port and blocks external/file/protected targets', () => {
  const origins = [portal, workspace];
  for (const value of [portal + '/enter', workspace + '/workbench/', portal.replace('http:', 'ws:') + '/events', 'about:blank', 'data:text/html,starting', `blob:${workspace}/asset-id`]) {
    expect(fixtureRequestAllowed(value, origins, undefined)).toBe(true);
  }
  for (const host of ['127.0.0.1', 'localhost', '[::1]']) {
    expect(fixtureRequestAllowed(`http://${host}:43210/workbench/`, origins, undefined)).toBe(false);
    expect(fixtureRequestAllowed(`http://${host}:43210/workbench/`, origins, '43210')).toBe(true);
    expect(fixtureRequestAllowed(`ws://${host}:43210/events`, origins, '43210')).toBe(true);
    expect(fixtureRequestAllowed(`http://${host}:43211/workbench/`, origins, '43210')).toBe(false);
    expect(fixtureRequestAllowed(`http://${host}:57081/workbench/`, [`http://${host}:57081`], '57081')).toBe(false);
  }
  for (const value of ['https://cloud.wor-ka.top/enter', 'https://example.com/', 'http://127.0.0.2:43210/', 'http://other.localhost:43210/', 'file:///etc/passwd', 'ftp://localhost:43210/', 'https://localhost:43210/', 'blob:file:///etc/passwd', 'blob:http://localhost:57081/id', portal + '.evil.test', portal.replace('://', '://user:pass@'), 'invalid-url']) {
    expect(fixtureRequestAllowed(value, origins, '43210')).toBe(false);
  }
});

test('bootstrap parses as CJS, installs network policy before real main and keeps diagnostics read-only', () => {
  const source = entryFixtureBootstrap(portal, workspace, name);
  expect(() => new Script(source)).not.toThrow();
  expect(source.indexOf('app.whenReady()')).toBeLessThan(source.indexOf("require('./dist/main.cjs')"));
  expect(source.indexOf('session.defaultSession.webRequest.onBeforeRequest')).toBeLessThan(source.indexOf("require('./dist/main.cjs')"));
  expect(source).toContain("app.exit(1)");
  expect(source).toContain("session.defaultSession.webRequest.onBeforeRequest");
  expect(source).toContain("resolve(data, 'dsh/workbench/connection.json')");
  expect(source).toContain("window.webContents.on('did-navigate', pinLocalWindow)");
  expect(source).toContain("Object.defineProperty(globalThis, '__workaEntryQA'");
  expect(source).toContain('get blockedRequests()');
  expect(source).toContain('get externalOpens()');
  expect(source).toContain('writable: false, configurable: false');
  expect(source).not.toMatch(/(?:session\.fetch|session\.cookies|BrowserWindow|ipcMain)\s*=/);
  expect(source).not.toMatch(/ignore-certificate-errors|disable-web-security|host-resolver-rules/);
  expect(source).not.toContain('details.url, resourceType'); // Logs keep no query tickets or credential-bearing URL.
});

test('real transformed directory retains UUID/ID/path/query checks and admits only exact HTTP fixture on restore', async () => {
  const root = await temporary();
  const ownerPath = resolve(repository, 'apps/desktop/src/owner-directory.ts');
  const result = await Bun.build({ entrypoints: [ownerPath], outdir: root, naming: 'directory.mjs', target: 'bun', format: 'esm', plugins: [{ name: 'assert-fixture-directory-source', setup(build) {
    build.onLoad({ filter: /(?:owner-directory|worka-source-contract)\.ts$/ }, async args => ({ contents: transformEntryFixtureSource(args.path.slice(repository.length + 1), await readFile(args.path, 'utf8'), transforms), loader: 'ts' }));
  } }] });
  expect(result.success).toBe(true);
  const actual = await import(resolve(root, 'directory.mjs')) as typeof import('../src/owner-directory');
  const source = { id: `cloud-${workspaceId}`, name: 'Fixture', kind: 'cloud' as const, origin: workspace, entryUrl: `${portal}/enter?workspace=${workspaceId}` };
  expect(actual.officialCloudWorkspace(workspace)).toBe(true);
  for (const value of [workspace.replace('45123', '45124'), workspace.replace('http:', 'https:'), `https://${workspaceId}.workspaces.wor-ka.top`, workspace.replace('://', '://user:pass@')]) expect(actual.officialCloudWorkspace(value)).toBe(false);
  expect(actual.parseCloudDirectory({ version: 1, sources: [source] })).toEqual([source]);
  for (const change of [{ id: 'cloud-another' }, { origin: workspace + '/' }, { entryUrl: source.entryUrl + '&desktop=not-allowed' }, { entryUrl: source.entryUrl + `&workspace=${workspaceId}` }, { entryUrl: source.entryUrl.replace('/enter?', '/other?') }, { entryUrl: source.entryUrl + '#fragment' }]) {
    expect(() => actual.parseCloudDirectory({ version: 1, sources: [{ ...source, ...change }] })).toThrow();
  }
  const registry = resolve(root, 'sources.json');
  await writeFile(registry, JSON.stringify({ version: 1, sources: [
    { ...source, instanceId: 'test-instance' },
    { id: 'remote-other', name: 'Other HTTP', kind: 'remote', origin: 'http://localhost:43210', entryUrl: 'http://localhost:43210/pair', instanceId: 'other-instance' },
  ] }));
  const unused = () => { throw new Error('Restore must not fetch or navigate'); };
  const directory = new actual.DesktopOwnerDirectory(registry, { localOrigin: () => 'http://127.0.0.1:43210', fetch: unused, navigate: unused, authenticate: unused });
  await directory.restore();
  expect(directory.sources().map(row => row.id)).toEqual(['local', source.id]);
});

test('build bundles real main/preload entirely in supplied temp directory and preserves production sources/runtime', async () => {
  const root = await temporary(), runtime = resolve(root, 'runtime'), icons = resolve(root, 'icons'), output = resolve(root, 'app');
  await mkdir(runtime); await mkdir(icons);
  await writeFile(resolve(runtime, 'sentinel.txt'), 'This fake runtime must never be launched or modified.');
  const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aWQAAAABJRU5ErkJggg==', 'base64');
  for (const name of ['tray.png', 'tray@2x.png', 'icon.png', 'window-icon.png']) await writeFile(resolve(icons, name), pixel);
  const productionPaths = ['apps/desktop/src/main.ts', 'apps/desktop/src/preload.ts', 'apps/desktop/src/owner-directory.ts', 'src/worka-source-contract.ts'];
  const before = await Promise.all(productionPaths.map(async file => hash(await readFile(resolve(repository, file)))));
  const built = await buildEntryFixtureApp({ directory: output, portalOrigin: portal, workspaceOrigin: workspace, runtime, iconsDirectory: icons });
  expect(built.appPath).toBe(await import('node:fs/promises').then(fs => fs.realpath(output)));
  expect(built.manifest.testOnly).toBe(true);
  expect(built.manifest.productionSourcesUnchanged).toBe(true);
  expect(built.manifest.transformations).toHaveLength(4);
  expect(built.manifest.sourceFiles.find(row => row.file.endsWith('/preload.ts'))?.loads).toBe(1);
  expect(built.manifest.sourceFiles.find(row => row.file.endsWith('/preload.ts'))?.sha256).toBe(built.manifest.sourceFiles.find(row => row.file.endsWith('/preload.ts'))?.outputSha256);
  expect(await readlink(resolve(output, '.runtime'))).toBe(await import('node:fs/promises').then(fs => fs.realpath(runtime)));
  expect(await readdir(runtime)).toEqual(['sentinel.txt']);
  expect(await readFile(resolve(runtime, 'sentinel.txt'), 'utf8')).toBe('This fake runtime must never be launched or modified.');
  expect(JSON.parse(await readFile(resolve(output, 'package.json'), 'utf8')).main).toBe('entry-bootstrap.cjs');
  const main = await readFile(resolve(output, 'dist/main.cjs'), 'utf8');
  const preload = await readFile(resolve(output, 'dist/preload.cjs'), 'utf8');
  expect(main).toContain('contextIsolation: true'); expect(main).toContain('sandbox: true');
  expect(main).toContain('session.fetch'); expect(main).toContain('worka:cloud-prepare');
  expect(main).toContain(portal); expect(main).toContain(workspace); expect(main).toContain(built.manifest.appName);
  expect(preload).toContain('contextBridge'); expect(preload).toContain('ipcRenderer'); expect(preload).toContain(portal);
  expect(await readFile(resolve(output, 'dist/tray.png'))).toEqual(pixel);
  expect(JSON.parse(await readFile(resolve(output, 'entry-fixture-manifest.json'), 'utf8'))).toEqual(built.manifest);
  for (const artifact of built.manifest.artifacts) expect(hash(await readFile(resolve(output, artifact.file)))).toBe(artifact.sha256);
  expect(await Promise.all(productionPaths.map(async file => hash(await readFile(resolve(repository, file)))))).toEqual(before);
  await expect(buildEntryFixtureApp({ directory: output, portalOrigin: portal, workspaceOrigin: workspace, runtime, iconsDirectory: icons })).rejects.toThrow('empty');
}, 30_000);

test('missing runtime/icons and production output destinations fail closed before bundling', async () => {
  const root = await temporary(), runtime = resolve(root, 'runtime'); await mkdir(runtime);
  await expect(buildEntryFixtureApp({ directory: resolve(root, 'no-runtime'), portalOrigin: portal, workspaceOrigin: workspace, runtime: resolve(root, 'absent') })).rejects.toThrow();
  await expect(buildEntryFixtureApp({ directory: resolve(root, 'no-icons'), portalOrigin: portal, workspaceOrigin: workspace, runtime, iconsDirectory: resolve(root, 'missing-icons') })).rejects.toThrow();
  await expect(buildEntryFixtureApp({ directory: resolve(repository, 'apps/desktop/dist'), portalOrigin: portal, workspaceOrigin: workspace, runtime })).rejects.toThrow('outside the source checkout');
  await expect(buildEntryFixtureApp({ directory: resolve(runtime, 'nested-output'), portalOrigin: portal, workspaceOrigin: workspace, runtime })).rejects.toThrow('separate');
  await symlink(repository, resolve(root, 'source-alias'), 'dir');
  await expect(buildEntryFixtureApp({ directory: resolve(root, 'source-alias/apps/desktop/dist'), portalOrigin: portal, workspaceOrigin: workspace, runtime })).rejects.toThrow('resolves into the source checkout');
  expect(await stat(resolve(root, 'no-runtime')).catch(() => undefined)).toBeUndefined();
  expect(await stat(resolve(root, 'no-icons')).catch(() => undefined)).toBeUndefined();
  expect(await readdir(runtime)).toEqual([]);
});

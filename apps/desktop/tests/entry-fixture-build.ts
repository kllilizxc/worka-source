/** Test-only adapter. It bundles real main/preload sources without changing them. */
import { createHash, randomUUID } from 'node:crypto';
import { copyFile, lstat, mkdir, readFile, readdir, realpath, stat, symlink, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path';

const repository = resolve(import.meta.dir, '../../..');
const desktop = resolve(repository, 'apps/desktop');
const sha256 = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const inside = (parent: string, child: string) => { const path = relative(parent, child); return path === '' || !path.startsWith('..' + sep) && path !== '..' && !isAbsolute(path); };
const sourceNames = ['apps/desktop/src/main.ts', 'apps/desktop/src/preload.ts', 'apps/desktop/src/owner-directory.ts', 'src/worka-source-contract.ts'] as const;
const portalHostname = 'cloud.worka-fixture.localhost';
const workspaceHostname = '01234567-1234-5678-9abc-0123456789ab.workspaces.worka-fixture.localhost';
async function canonicalDestination(path: string): Promise<string> {
  try { return await realpath(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; return resolve(await canonicalDestination(dirname(path)), basename(path)); }
}

export interface EntryFixtureOptions {
  directory: string;
  portalOrigin: string;
  workspaceOrigin: string;
  runtime?: string;
  /** Build-helper unit tests may supply disposable PNGs; normal runs use dist. */
  iconsDirectory?: string;
}
export interface FixtureTransform { file: string; name: string; before: string; after: string; expectedCount: 1 }

export function fixtureOrigins(portalOrigin: string, workspaceOrigin: string) {
  for (const [name, value] of Object.entries({ portalOrigin, workspaceOrigin })) {
    const url = new URL(value);
    if (url.origin !== value || url.protocol !== 'http:' || url.username || url.password || !url.port || url.port === '57081'
      || !(url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname.endsWith('.localhost'))) {
      throw new Error(`${name} must be an exact, explicit-port HTTP loopback fixture origin, excluding protected port 57081`);
    }
  }
  if (new URL(portalOrigin).hostname !== portalHostname || new URL(workspaceOrigin).hostname !== workspaceHostname
    || new URL(portalOrigin).port !== new URL(workspaceOrigin).port) throw new Error('Only the fixed portal/workspace fixture hostnames on the same port are supported');
  return { portalOrigin, workspaceOrigin };
}

/** Exact, single-occurrence anchors deliberately stop working after source drift. */
export function entryFixtureTransforms(portalOrigin: string, workspaceOrigin: string, appName: string): FixtureTransform[] {
  fixtureOrigins(portalOrigin, workspaceOrigin);
  if (!/^Worka Entry QA [a-f0-9-]+$/.test(appName)) throw new Error('The fixture needs a unique QA application name');
  return [
    { file: 'src/worka-source-contract.ts', name: 'fixture-portal-origin', expectedCount: 1,
      before: "export const WORKA_CLOUD_PORTAL = 'https://cloud.wor-ka.top';",
      after: `export const WORKA_CLOUD_PORTAL = ${JSON.stringify(portalOrigin)};` },
    { file: 'apps/desktop/src/owner-directory.ts', name: 'exact-fixture-workspace', expectedCount: 1,
      before: "return url.protocol === 'https:' && !url.username && !url.password && !url.port && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\\.workspaces\\.wor-ka\\.top$/.test(url.hostname);",
      after: `return url.origin === ${JSON.stringify(workspaceOrigin)} && !url.username && !url.password;` },
    { file: 'apps/desktop/src/owner-directory.ts', name: 'restore-exact-fixture-origin', expectedCount: 1,
      before: "return url.origin === value && url.protocol === 'https:' && !url.username && !url.password;",
      after: `return url.origin === value && (url.protocol === 'https:' || url.origin === ${JSON.stringify(workspaceOrigin)}) && !url.username && !url.password;` },
    { file: 'apps/desktop/src/main.ts', name: 'isolated-application-name', expectedCount: 1,
      before: "app.setName('Worka');", after: `app.setName(${JSON.stringify(appName)});` },
  ];
}

export function transformEntryFixtureSource(file: string, source: string, transforms: FixtureTransform[]): string {
  for (const transform of transforms.filter(row => row.file === file)) {
    const count = source.split(transform.before).length - 1;
    if (count !== transform.expectedCount) throw new Error(`Fixture transform ${transform.name} expected exactly 1 anchor in ${file}; found ${count}`);
    source = source.replace(transform.before, transform.after);
  }
  return source;
}

/** This same pure predicate is serialized into the real Electron bootstrap. */
export function fixtureRequestAllowed(value: string, fixtureOrigins: string[], runtimePort: string | undefined): boolean {
  try {
    const url = new URL(value);
    if (url.username || url.password || url.port === '57081') return false;
    if (value === 'about:blank' || url.protocol === 'data:') return true;
    if (url.protocol === 'blob:') return fixtureRequestAllowed(url.pathname, fixtureOrigins, runtimePort);
    if (!['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol)) return false;
    // WebSocket traffic is only allowed to the exact HTTP(S) fixture authority.
    const origin = url.origin.replace(/^ws:/, 'http:').replace(/^wss:/, 'https:');
    if (fixtureOrigins.includes(origin)) return true;
    return (url.protocol === 'http:' || url.protocol === 'ws:') && !!runtimePort && runtimePort !== '57081' && url.port === runtimePort
      && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  } catch { return false; }
}

export function entryFixtureBootstrap(portalOrigin: string, workspaceOrigin: string, appName: string): string {
  fixtureOrigins(portalOrigin, workspaceOrigin);
  return `'use strict';
// GENERATED TEST-ONLY BOOTSTRAP. Never use this file as a production entrypoint.
const { app, session, shell } = require('electron');
const { mkdirSync, readFileSync, realpathSync, lstatSync } = require('node:fs');
const { isAbsolute, resolve, relative, sep } = require('node:path');
const fixtureOrigins = ${JSON.stringify([portalOrigin, workspaceOrigin])};
const fixtureRequestAllowed = ${fixtureRequestAllowed.toString()};
const requestedData = process.env.WORKA_DESKTOP_DATA_DIR;
if (!requestedData || !isAbsolute(requestedData)) throw new Error('Entry QA requires an absolute, disposable WORKA_DESKTOP_DATA_DIR');
if (!lstatSync(requestedData).isDirectory() || lstatSync(requestedData).isSymbolicLink()) throw new Error('Entry QA data must be an existing, non-symlink disposable directory');
const data = resolve(requestedData), canonicalData = realpathSync(data);
const fixtureRoot = realpathSync(resolve(__dirname, '..'));
const dataRelative = relative(fixtureRoot, canonicalData);
if (!dataRelative || dataRelative === '..' || dataRelative.startsWith('..' + sep) || isAbsolute(dataRelative)
    || canonicalData === realpathSync(__dirname) || canonicalData.startsWith(realpathSync(__dirname) + sep)) throw new Error('Entry QA data must be a separate directory inside this disposable fixture tree');
app.setName(${JSON.stringify(appName)});
app.setPath('userData', data);
for (const [name, directory] of [['sessionData', 'electron-session'], ['documents', 'documents']]) {
  const path = resolve(data, directory); mkdirSync(path, { recursive: true, mode: 0o700 });
  if (lstatSync(path).isSymbolicLink()) throw new Error('Entry QA paths must not be symlinks');
  app.setPath(name, path);
}
let mainWindow, runtimePort;
const blockedRequests = [], externalOpens = [];
function requestSummary(value) {
  try { const url = new URL(value); return { origin: url.origin === 'null' ? url.protocol : url.origin }; }
  catch { return { origin: 'invalid-url' }; }
}
// Reads only this run's real host receipt. Cookies, tokens and IPC stay untouched.
function hostPort() {
  try {
    const value = JSON.parse(readFileSync(resolve(data, 'dsh/workbench/connection.json'), 'utf8'));
    const url = new URL(value.url);
    if (url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.port && url.port !== '57081'
        && url.pathname === '/workbench/api' && !url.username && !url.password && !url.search && !url.hash) return url.port;
  } catch {}
}
function pinLocalWindow() {
  if (runtimePort && runtimePort !== hostPort()) runtimePort = undefined;
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    const url = new URL(mainWindow.webContents.getURL());
    if (url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.pathname === '/workbench/' && url.port === hostPort()) runtimePort = url.port;
  } catch {}
}
app.on('browser-window-created', (_event, window) => {
  if (mainWindow) return;
  mainWindow = window;
  window.webContents.on('did-navigate', pinLocalWindow);
  window.webContents.on('did-navigate-in-page', pinLocalWindow);
});
// The only overridden Electron method prevents opening the user's browser.
shell.openExternal = async value => { externalOpens.push(requestSummary(value)); throw new Error('Entry QA blocked shell.openExternal'); };
Object.defineProperty(globalThis, '__workaEntryQA', { value: Object.freeze({
  get blockedRequests() { return Object.freeze(blockedRequests.map(row => Object.freeze({ ...row }))); },
  get externalOpens() { return Object.freeze(externalOpens.map(row => Object.freeze({ ...row }))); },
  get isolation() { return Object.freeze({ testOnly: true, runtimePort: runtimePort || hostPort() || null,
    userData: app.getPath('userData'), sessionData: app.getPath('sessionData'), documents: app.getPath('documents') }); }
}), writable: false, configurable: false });
// Install FIRST, then import main: failure cannot leave an unguarded app running.
void app.whenReady().then(() => {
  session.defaultSession.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (details, callback) => {
    pinLocalWindow();
    const cancel = !fixtureRequestAllowed(details.url, fixtureOrigins, runtimePort || hostPort());
    if (cancel) blockedRequests.push({ ...requestSummary(details.url), resourceType: details.resourceType });
    callback({ cancel });
  });
  require('./dist/main.cjs');
}).catch(error => { console.error('Entry QA bootstrap failed:', error); app.exit(1); });
`;
}

export async function buildEntryFixtureApp(options: EntryFixtureOptions) {
  const origins = fixtureOrigins(options.portalOrigin, options.workspaceOrigin);
  let appPath = resolve(options.directory);
  if (inside(repository, appPath) || inside(appPath, repository)) throw new Error('Fixture output must be a disposable directory outside the source checkout');
  const canonicalOutput = await canonicalDestination(appPath), canonicalRepository = await realpath(repository);
  if (inside(canonicalRepository, canonicalOutput) || inside(canonicalOutput, canonicalRepository)) throw new Error('Fixture output resolves into the source checkout');
  const runtime = await realpath(resolve(options.runtime ?? resolve(desktop, '.runtime')));
  if (!(await stat(runtime)).isDirectory() || inside(canonicalOutput, runtime) || inside(runtime, canonicalOutput)) throw new Error('A separate, already-prepared runtime directory is required');
  const icons = resolve(options.iconsDirectory ?? resolve(desktop, 'dist'));
  const iconNames = ['tray.png', 'tray@2x.png', 'icon.png', 'window-icon.png'];
  for (const name of iconNames) if (!(await stat(resolve(icons, name))).isFile()) throw new Error(`Missing prepared desktop icon: ${name}`);
  const existing = await lstat(appPath).catch(error => { if (error.code === 'ENOENT') return undefined; throw error; });
  if (existing && (!existing.isDirectory() || existing.isSymbolicLink() || (await readdir(appPath)).length)) throw new Error('Fixture output must be an empty, non-symlink directory');
  const appName = `Worka Entry QA ${randomUUID()}`;
  const transforms = entryFixtureTransforms(origins.portalOrigin, origins.workspaceOrigin, appName);
  const originals = new Map<string, string>();
  for (const file of sourceNames) {
    const source = await readFile(resolve(repository, file), 'utf8'); originals.set(file, source);
    transformEntryFixtureSource(file, source, transforms);
  }
  await mkdir(resolve(appPath, 'dist'), { recursive: true, mode: 0o700 });
  appPath = await realpath(appPath);
  if (inside(repository, appPath) || inside(appPath, repository) || inside(appPath, runtime)) throw new Error('Fixture output resolves into protected source/runtime paths');
  const observed = new Map<string, { sha256: string; outputSha256: string; loads: number }>();
  const built = await Bun.build({
    entrypoints: [resolve(desktop, 'src/main.ts'), resolve(desktop, 'src/preload.ts')],
    outdir: resolve(appPath, 'dist'), naming: '[name].cjs', target: 'node', format: 'cjs', external: ['electron'],
    plugins: [{ name: 'test-only-exact-entry-origins', setup(build) {
      build.onLoad({ filter: /\.ts$/ }, async args => {
        if (!inside(repository, args.path)) return;
        const file = relative(repository, args.path).split(sep).join('/');
        const source = await readFile(args.path, 'utf8');
        if (originals.has(file) && originals.get(file) !== source) throw new Error(`Source changed during fixture build: ${file}`);
        const contents = transformEntryFixtureSource(file, source, transforms);
        const prior = observed.get(file);
        observed.set(file, { sha256: sha256(source), outputSha256: sha256(contents), loads: (prior?.loads ?? 0) + 1 });
        return { contents, loader: 'ts' };
      });
    } }],
  });
  if (!built.success) throw new AggregateError(built.logs, 'Test-only desktop fixture build failed');
  for (const file of sourceNames) if (!observed.has(file)) throw new Error(`Real source missing from fixture build: ${file}`);
  for (const [file, record] of observed) if (sha256(await readFile(resolve(repository, file))) !== record.sha256) throw new Error(`Production source changed during fixture build: ${file}`);
  for (const file of new Set(transforms.map(row => row.file))) if (observed.get(file)?.loads !== 1) throw new Error(`Expected one Bun transform load for ${file}`);
  await symlink(runtime, resolve(appPath, '.runtime'), 'dir');
  for (const name of iconNames) await copyFile(resolve(icons, name), resolve(appPath, 'dist', name));
  await writeFile(resolve(appPath, 'entry-bootstrap.cjs'), entryFixtureBootstrap(origins.portalOrigin, origins.workspaceOrigin, appName), { mode: 0o600 });
  await writeFile(resolve(appPath, 'package.json'), JSON.stringify({ name: 'worka-entry-qa', productName: appName, version: '0.0.0-test-only', private: true, main: 'entry-bootstrap.cjs' }, null, 2) + '\n', { mode: 0o600 });
  const manifest = {
    version: 1, testOnly: true, appName, ...origins,
    runtime: { path: runtime, link: '.runtime', copied: false, modified: false },
    entrypoints: ['apps/desktop/src/main.ts', 'apps/desktop/src/preload.ts'],
    bootstrap: 'entry-bootstrap.cjs', productionSourcesUnchanged: true,
    sourceFiles: [...observed].sort(([a], [b]) => a.localeCompare(b)).map(([file, row]) => ({ file, ...row })),
    transformations: transforms.map(row => ({ ...row, count: 1 })),
    protectedPort: 57081,
    networkPolicy: 'Exact fixture origins plus isolated host receipt port, pinned by real main-window local navigation; all other external/file requests denied',
    artifacts: await Promise.all(['dist/main.cjs', 'dist/preload.cjs', 'entry-bootstrap.cjs', 'package.json', ...iconNames.map(name => 'dist/' + name)].map(async file => ({ file, sha256: sha256(await readFile(resolve(appPath, file))) }))),
  };
  await writeFile(resolve(appPath, 'entry-fixture-manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600 });
  return { appPath, manifest };
}

if (import.meta.main) {
  const args = new Map<string, string>();
  for (let index = 2; index < process.argv.length; index += 2) {
    const flag = process.argv[index], value = process.argv[index + 1];
    if (!['--directory', '--portal', '--workspace', '--runtime'].includes(flag!) || !value || args.has(flag!)) throw new Error('Usage: bun entry-fixture-build.ts --directory DIR --portal ORIGIN --workspace ORIGIN [--runtime DIR]');
    args.set(flag!, value);
  }
  for (const flag of ['--directory', '--portal', '--workspace']) if (!args.has(flag)) throw new Error(`Missing ${flag}`);
  console.log(JSON.stringify(await buildEntryFixtureApp({ directory: args.get('--directory')!, portalOrigin: args.get('--portal')!, workspaceOrigin: args.get('--workspace')!, runtime: args.get('--runtime') })));
}

import { expect, test, spyOn } from 'bun:test';
import { githubReleaseProvider, githubAppUpdaterFactory, WorkaMacUpdater, WorkaWindowsUpdater, suppressUpdaterLogging } from '../src/github-app-updater';
import { AppUpdates, GitHubUpdateAuthorizationRequired, type AppUpdater as WorkaAppUpdater } from '../src/app-updates';
import { AppUpdater } from 'electron-updater/out/AppUpdater';
import { NsisUpdater } from 'electron-updater/out/NsisUpdater';
import type { ElectronHttpExecutor } from 'electron-updater/out/electronHttpExecutor';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import semver from 'semver';

const source = { provider: 'github' as const, host: 'git.example.test', owner: 'team', repo: 'worka' };
const base = `https://${source.host}/api/v3/repos/team/worka/releases`;
function fixture(version: string | null = '1.2.0', stagingPercentage?: number) {
  const Provider = githubReleaseProvider(source, version ?? undefined, 'test-token');
  const provider = new Provider({}, {} as any, { platform: 'darwin', executor: {}, isUseMultipleRangeRequest: false } as any);
  const release = { tag_name: 'v1.2.0', draft: false, prerelease: false, assets: [
    { name: 'latest-mac.yml', url: base + '/assets/1' },
    { name: 'Worka-1.2.0-mac.zip', url: base + '/assets/2' },
  ] };
  const requests: string[] = [];
  spyOn(provider as any, 'httpRequest').mockImplementation(async (url: any, headers: any) => {
    requests.push(url.href); expect(headers.authorization).toBe('token test-token');
    return url.href.endsWith('/assets/1') ? 'version: 1.2.0\nfiles:\n  - url: Worka-1.2.0-mac.zip\n    sha512: digest\n' + (stagingPercentage === undefined ? '' : `stagingPercentage: ${stagingPercentage}\n`) : JSON.stringify(release);
  });
  return { provider, release, requests };
}
test('authenticated downloads use the pinned tag and only its own API assets', async () => {
  const f = fixture(), info = await f.provider.getLatestVersion();
  expect(f.requests).toEqual([base + '/tags/v1.2.0', base + '/assets/1']);
  expect(f.provider.resolveFiles(info)[0]!.url.href).toBe(base + '/assets/2');
  expect(f.provider.fileExtraDownloadHeaders?.authorization).toBe('token test-token');
});
test('authenticated latest checks use the same origin validation as pinned downloads', async () => {
  const f = fixture(null);
  await f.provider.getLatestVersion();
  expect(f.requests[0]).toBe(base + '/latest');
  f.release.assets[0]!.url = 'https://other.example.test/assets/1';
  await expect(f.provider.getLatestVersion()).rejects.toThrow('固定更新源');
});
test('a private github.com Release uses the GitHub API with origin-bound credentials', async () => {
  const github = { provider: 'github' as const, host: 'github.com', owner: 'team', repo: 'worka' };
  const api = 'https://api.github.com/repos/team/worka/releases';
  const Provider = githubReleaseProvider(github, '1.2.0', 'private-token');
  const provider = new Provider({}, {} as any, { platform: 'darwin', executor: {}, isUseMultipleRangeRequest: false } as any);
  const seen: string[] = [];
  spyOn(provider as any, 'httpRequest').mockImplementation(async (url: URL, headers: Record<string,string>) => {
    seen.push(url.href); expect(headers.authorization).toBe('token private-token');
    if (url.href.endsWith('/assets/1')) return 'version: 1.2.0\nfiles:\n  - url: Worka-1.2.0-mac.zip\n    sha512: digest\n';
    return JSON.stringify({tag_name:'v1.2.0',draft:false,prerelease:false,assets:[{name:'latest-mac.yml',url:api+'/assets/1'},{name:'Worka-1.2.0-mac.zip',url:api+'/assets/2'}]});
  });
  const info = await provider.getLatestVersion();
  expect(seen).toEqual([api+'/tags/v1.2.0',api+'/assets/1']);
  expect(provider.resolveFiles(info)[0]!.url.href).toBe(api+'/assets/2');
  expect(provider.fileExtraDownloadHeaders?.authorization).toBe('token private-token');
});
test('private feed without credentials stops before anonymous discovery', async () => {
  const factory = githubAppUpdaterFactory(async () => ({}));
  const privateSource = {provider:'github' as const, host:'github.com', owner:'team', repo:'private', requiresAuth:true as const};
  await expect(factory(privateSource)).rejects.toBeInstanceOf(GitHubUpdateAuthorizationRequired);
  await expect(factory(privateSource,'1.2.0')).rejects.toBeInstanceOf(GitHubUpdateAuthorizationRequired);
});
test('public Windows discovery and pinned installer downloads do not read or send stored credentials', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'worka-public-update-'));
  const require = createRequire(import.meta.url), electron = require.resolve('electron'), cached = require.cache[electron];
  // The native updater runs unchanged; only Electron's application and network are fixtures.
  require.cache[electron] = { id: electron, filename: electron, loaded: true, exports: { app: { getVersion: () => '1.0.0' } } } as any;
  const publicSource = { provider: 'github' as const, host: 'github.com', owner: 'team', repo: 'public-worka' };
  const releasePath = '/team/public-worka/releases';
  const installer = 'Worka-1.2.0-external-win-x64.exe', bytes = Buffer.from('public Windows installer');
  const digest = createHash('sha512').update(bytes).digest('base64');
  const metadata = `version: 1.2.0\nworkaEdition: external\nfiles:\n  - url: ${installer}\n    sha512: ${digest}\n    size: ${bytes.length}\n`;
  const requests: string[] = [], downloads: string[] = [], stages: string[] = [];
  let authorizationReads = 0;
  const factory = githubAppUpdaterFactory(async () => { authorizationReads++; throw new Error('Stored credentials must not affect a public update'); }, 'win32');
  try {
    for (const version of [undefined, '1.2.0']) {
      const context = version ? { roundId: '12345678-1234-1234-1234-123456789abc', fromVersion: '1.0.0', targetVersion: version,
        edition: 'external' as const, record: async (stage: string) => { stages.push(stage); } } : undefined;
      const updater = await factory(publicSource, version, context) as WorkaWindowsUpdater & {
        _testOnlyOptions: { platform: 'win32' }; httpExecutor: ElectronHttpExecutor;
      };
      expect(updater).toBeInstanceOf(WorkaWindowsUpdater);
      updater._testOnlyOptions = { platform: 'win32' };
      await factory(publicSource, version, context); // Reuse the same updater with the fixture platform.
      Object.assign(updater, { app: { version: '1.0.0', name: 'Worka', isPackaged: true, whenReady: async () => {}, baseCachePath: directory },
        stagingUserIdPromise: { value: Promise.resolve('00000000-0000-4000-8000-000000000001') },
        configOnDisk: { value: Promise.resolve({ updaterCacheDirName: 'public-update' }) } });
      updater.autoDownload = false; updater.autoInstallOnAppQuit = false; updater.disableDifferentialDownload = true;
      spyOn(updater.httpExecutor, 'request').mockImplementation(async (options: any) => {
        expect(options.headers?.authorization).toBeUndefined(); expect(options.headers?.Authorization).toBeUndefined();
        const path = new URL(options.path, `https://${options.hostname}`).pathname; requests.push(path);
        if (path === `${releasePath}.atom`) return `<feed><entry><link href="https://github.com${releasePath}/tag/v1.2.0"/><title>Worka</title><content>Public update</content></entry></feed>`;
        if (path === `${releasePath}/latest`) return JSON.stringify({ tag_name: 'v1.2.0' });
        if (path === `${releasePath}/download/v1.2.0/latest.yml`) return metadata;
        throw new Error(`Unexpected update request: ${path}`);
      });
      spyOn(updater.httpExecutor, 'download').mockImplementation(async (url: URL, destination: string, options: any) => {
        expect(options.headers?.authorization).toBeUndefined(); expect(options.headers?.Authorization).toBeUndefined();
        expect(options.sha512).toBe(digest); downloads.push(url.href); await writeFile(destination, bytes); return destination;
      });
      const result = await updater.checkForUpdates();
      expect(result?.isUpdateAvailable).toBe(true); expect((result?.updateInfo as any).workaEdition).toBe('external');
      if (version) {
        const paths = await updater.downloadUpdate();
        expect(await readFile(paths[0]!)).toEqual(bytes);
        expect(stages).toEqual(['download-started', 'download-complete']);
        stages.length = 0;
        await updater.downloadUpdate();
        expect(stages).toEqual(['cached-selected']);
      }
    }
    expect(authorizationReads).toBe(0);
    expect(requests).toEqual([`${releasePath}.atom`, `${releasePath}/latest`, `${releasePath}/download/v1.2.0/latest.yml`, `${releasePath}/download/v1.2.0/latest.yml`]);
    expect(downloads).toEqual([`https://github.com${releasePath}/download/v1.2.0/${installer}`]);
  } finally {
    if (cached) require.cache[electron] = cached; else delete require.cache[electron];
    await rm(directory, { recursive: true, force: true });
  }
});

test('accepted Windows updates always request silent installation and forced relaunch', () => {
  const install = spyOn(NsisUpdater.prototype, 'quitAndInstall').mockImplementation(() => {});
  try {
    (Object.create(WorkaWindowsUpdater.prototype) as WorkaWindowsUpdater).quitAndInstall();
    expect(install).toHaveBeenCalledTimes(1);
    expect(install).toHaveBeenCalledWith(true, true);
  } finally { install.mockRestore(); }
});
test('the real electron updater does not print raw error stacks and Worka keeps a safe warning', async () => {
  class FixtureUpdater extends AppUpdater {
    constructor() { super(null, { version:'1.0.0' } as any); }
    protected async doDownloadUpdate() { return []; }
    quitAndInstall() {}
  }
  const updater = new FixtureUpdater();
  const output = spyOn(console, 'error').mockImplementation(() => {});
  try {
    updater.emit('error', new Error('synthetic-secret'));
    expect(output.mock.calls.some(call => String(call[0]).includes('synthetic-secret'))).toBe(true);
    output.mockClear();
    suppressUpdaterLogging(updater);
    (updater as any).checkForUpdates = async () => null;
    const logs: string[] = [];
    const app = new AppUpdates(source, '1.0.0', 'internal', async () => ({}),
      () => updater as unknown as WorkaAppUpdater, value => logs.push(value), {load:async()=>undefined,save:async()=>{}});
    await app.check();
    updater.emit('error', new Error('synthetic-secret'));
    expect(output).not.toHaveBeenCalled();
    expect(logs).toEqual(['App update: updater reported an error']);
    expect(JSON.stringify(logs)).not.toContain('synthetic-secret');
  } finally { output.mockRestore(); }
});
test('a Release cannot redirect a credential to another origin or repository', async () => {
  for (const url of ['https://other.example.test/assets/1', base.replace('/team/', '/other/') + '/assets/1']) {
    const f = fixture(); f.release.assets[0]!.url = url;
    await expect(f.provider.getLatestVersion()).rejects.toThrow('固定更新源');
    expect(f.requests).toHaveLength(1);
  }
});
test('drafts and mismatched pinned tags never become install targets', async () => {
  const f = fixture(); f.release.tag_name = 'v1.3.0';
  await expect(f.provider.getLatestVersion()).rejects.toThrow('不可用');
});

test('custom provider preserves staging and electron-updater rejects a zero-percent release', async () => {
  const { provider } = fixture(null, 0), info = await provider.getLatestVersion();
  expect(info.stagingPercentage).toBe(0);
  const updater = Object.create(AppUpdater.prototype);
  Object.assign(updater, { currentVersion: semver.parse('1.0.0'), isUpdateSupported: () => true,
    stagingUserIdPromise: { value: Promise.resolve('00000000-0000-4000-8000-000000000001') }, _logger: { info() {} } });
  expect(await updater.isUpdateAvailable(info)).toBe(false);
});

test('an accepted pinned download remains available after the Release is halted', async () => {
  const info = await fixture(null, 0).provider.getLatestVersion();
  const upstream = spyOn(AppUpdater.prototype as any, 'getUpdateInfoAndProvider').mockResolvedValue({ info, provider: {} });
  try {
    const updater = Object.create(WorkaMacUpdater.prototype);
    Object.assign(updater, { pinned: true, currentVersion: semver.parse('1.0.0'), isUpdateSupported: () => true,
      stagingUserIdPromise: { value: Promise.resolve('00000000-0000-4000-8000-000000000001') }, _logger: { info() {} } });
    const selected = await updater.getUpdateInfoAndProvider();
    expect(await updater.isUpdateAvailable(selected.info)).toBe(true);
    expect(info.stagingPercentage).toBe(0); // Provider metadata was not mutated.
  } finally { upstream.mockRestore(); }
});

test('Windows authenticated GitHub provider fetches the pinned latest.yml and installer', async () => {
  const Provider = githubReleaseProvider(source, '1.2.0', 'test-token', 'win32');
  const provider = new Provider({}, {} as any, {platform: 'win32', executor: {}, isUseMultipleRangeRequest: false} as any);
  const calls: string[] = [];
  spyOn(provider as any, 'httpRequest').mockImplementation(async (url: URL, headers: Record<string, string>) => {
    calls.push(url.href); expect(headers.authorization).toBe('token test-token');
    if (url.href.endsWith('/assets/3')) return 'version: 1.2.0\nfiles:\n  - url: Worka-1.2.0-external-win-x64.exe\n    sha512: digest\nworkaEdition: external\n';
    return JSON.stringify({tag_name:'v1.2.0',draft:false,prerelease:false,assets:[
      {name:'latest.yml',url:base+'/assets/3'},
      {name:'Worka-1.2.0-external-win-x64.exe',url:base+'/assets/4'},
    ]});
  });
  const info = await provider.getLatestVersion();
  expect((info as any).workaEdition).toBe('external');
  expect(calls).toEqual([base+'/tags/v1.2.0',base+'/assets/3']);
  expect(provider.resolveFiles(info)[0]!.url.href).toBe(base+'/assets/4');
});
if (process.platform === 'win32') test('the Windows updater factory selects native NSIS and requires auth for private Releases', async () => {
  const factory = githubAppUpdaterFactory(async () => ({ token: 'test-token' }), 'win32');
  expect(await factory({ ...source, requiresAuth: true })).toBeInstanceOf(WorkaWindowsUpdater);
  expect(await factory({ ...source, requiresAuth: true }, '1.2.0')).toBeInstanceOf(WorkaWindowsUpdater);
});

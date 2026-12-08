import { expect, test } from 'bun:test';
import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';
import { HttpExecutor, CancellationToken, safeStringifyJson } from 'builder-util-runtime';
import '../src/github-app-updater';

const require = createRequire(import.meta.url);

test('the updater and application resolve the same audited runtime', () => {
  const fromUpdater = createRequire(require.resolve('electron-updater/out/electronHttpExecutor'));
  expect(fromUpdater.resolve('builder-util-runtime')).toBe(require.resolve('builder-util-runtime'));
  expect(fromUpdater('builder-util-runtime/package.json').version).toBe('9.7.0');
});

test('HTTPS redirects remove sensitive headers across origins while preserving ordinary headers', () => {
  for (const target of ['https://other.example.test/file?signature=fixture-signed-url', 'https://api.github.com:444/file', 'http://api.github.com/file']) {
    const options = { protocol: 'https:', hostname: 'api.github.com', path: '/assets/1', headers: {
      Authorization: 'token fixture-secret', 'Proxy-Authorization': 'proxy-secret', Cookie: 'cookie-secret', 'X-Api-Key': 'api-secret', accept: 'application/octet-stream', range: 'bytes=0-10',
    } };
    const redirect = HttpExecutor.prepareRedirectUrlOptions(target, options);
    expect(redirect.headers).toMatchObject({accept:'application/octet-stream',range:'bytes=0-10'});
    for (const name of ['Authorization', 'Proxy-Authorization', 'Cookie', 'X-Api-Key']) expect((redirect.headers as Record<string, unknown>)[name]).toBeUndefined();
  }
  const sameOrigin = HttpExecutor.prepareRedirectUrlOptions('https://api.github.com/other', { protocol:'https:', hostname:'api.github.com', path:'/assets/1', headers:{authorization:'token fixture-secret', accept:'application/octet-stream'} });
  expect((sameOrigin.headers as Record<string, unknown>).authorization).toBe('token fixture-secret');
});

test('debug request logging hides signed paths and authorization without disabling debug', async () => {
  const debug = require('debug'); const previous = process.env.DEBUG; const originalLog = debug.log;
  const messages: string[] = [];
  debug.log = (...args: unknown[]) => { messages.push(args.map(String).join(' ')); };
  debug.enable('electron-builder');
  try {
    class SyntheticExecutor extends HttpExecutor<any> {
      createRequest(_options: any, callback: (response: any) => void) {
        const request: any = new EventEmitter();
        request.respond = () => { const response: any = new EventEmitter(); response.statusCode = 200; response.statusMessage = 'OK'; response.headers = {}; response.setEncoding = () => {}; callback(response); queueMicrotask(() => {response.emit('data', 'ok'); response.emit('end');}); };
        return request;
      }
    }
    const options = {protocol:'https:', hostname:'release.example.test', path:'/asset?signature=fixture-signed-url', headers:{authorization:'token fixture-secret',accept:'application/octet-stream'}};
    const serialized = safeStringifyJson(options);
    expect(serialized).not.toContain('fixture-signed-url'); expect(serialized).not.toContain('fixture-secret'); expect(serialized).toContain('application/octet-stream');
    const executor = new SyntheticExecutor();
    expect(await executor.doApiRequest(options, new CancellationToken(), request => request.respond())).toBe('ok');
    expect(messages.length).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(messages)).not.toContain('fixture-signed-url'); expect(JSON.stringify(messages)).not.toContain('fixture-secret');
  } finally { debug.log = originalLog; debug.disable(); if (previous) debug.enable(previous); }
});

test('private release metadata follows an Electron redirect without forwarding the repository token', async () => {
  const { ElectronHttpExecutor } = require('electron-updater/out/electronHttpExecutor');
  const { githubReleaseProvider } = require('../src/github-app-updater');
  const requests: Array<{hostname:string; path:string; headers:Record<string,string>}> = [];
  class StubElectronExecutor extends ElectronHttpExecutor {
    createRequest(options: any, callback: (response: any) => void): any {
      requests.push({hostname:options.hostname,path:options.path,headers:{...options.headers}});
      const request: any = new EventEmitter();
      request.abort = () => {};
      request.end = () => queueMicrotask(() => {
        if (options.path.endsWith('/assets/1')) {
          request.emit('redirect', 302, 'GET', 'https://files.example.test/download?signature=fixture-signed-url');
          return;
        }
        const response: any = new EventEmitter(); response.statusCode = 200; response.statusMessage = 'OK'; response.headers = {}; response.setEncoding = () => {};
        callback(response);
        const body = options.hostname === 'files.example.test'
          ? 'version: 1.2.0\nfiles:\n  - url: Worka-1.2.0-mac.zip\n    sha512: digest\n'
          : JSON.stringify({tag_name:'v1.2.0',draft:false,prerelease:false,assets:[{name:'latest-mac.yml',url:'https://api.github.com/repos/team/worka/releases/assets/1'},{name:'Worka-1.2.0-mac.zip',url:'https://api.github.com/repos/team/worka/releases/assets/2'}]});
        queueMicrotask(() => {response.emit('data', body); response.emit('end');});
      });
      return request;
    }
  }
  const providerClass = githubReleaseProvider({provider:'github',host:'github.com',owner:'team',repo:'worka'}, undefined, 'fixture-secret');
  const provider = new providerClass({}, {} as any, {platform:'darwin',executor:new StubElectronExecutor(),isUseMultipleRangeRequest:false});
  const info = await provider.getLatestVersion();
  expect(info.version).toBe('1.2.0'); expect(requests).toHaveLength(3);
  expect(requests[0]!.headers.authorization).toBe('token fixture-secret');
  expect(requests[1]!.headers.authorization).toBe('token fixture-secret');
  expect(requests[2]!.hostname).toBe('files.example.test');
  expect(requests[2]!.headers.authorization).toBeUndefined();
  expect(provider.resolveFiles(info)[0]!.url.href).toBe('https://api.github.com/repos/team/worka/releases/assets/2');
});

test('Electron asset download strips authorization before following a signed cross-origin redirect', async () => {
  const { ElectronHttpExecutor } = require('electron-updater/out/electronHttpExecutor');
  const { Readable } = require('node:stream');
  const { mkdtemp, readFile, rm } = require('node:fs/promises');
  const { tmpdir } = require('node:os'); const { join } = require('node:path');
  const requests: Array<{hostname:string; headers:Record<string,string>}> = [];
  class StubElectronExecutor extends ElectronHttpExecutor {
    createRequest(options: any, callback: (response: any) => void): any {
      requests.push({hostname:options.hostname,headers:{...options.headers}});
      const request: any = new EventEmitter(); request.abort = () => {};
      request.end = () => queueMicrotask(() => {
        if (options.hostname === 'api.github.com') { request.emit('redirect', 302, 'GET', 'https://files.example.test/download?signature=fixture-signed-url'); return; }
        const response: any = Readable.from([Buffer.from('synthetic ZIP bytes')]); response.statusCode = 200; response.statusMessage = 'OK'; response.headers = {}; callback(response);
      });
      return request;
    }
  }
  const directory = await mkdtemp(join(tmpdir(), 'worka-updater-redirect-'));
  try {
    const destination = join(directory, 'fixture.zip');
    await new StubElectronExecutor().download(new URL('https://api.github.com/repos/team/worka/releases/assets/2'), destination, {headers:{authorization:'token fixture-secret',accept:'application/octet-stream'},cancellationToken:new CancellationToken()});
    expect(await readFile(destination, 'utf8')).toBe('synthetic ZIP bytes'); expect(requests).toHaveLength(2);
    expect(requests[0]!.headers.authorization).toBe('token fixture-secret');
    expect(requests[1]!.hostname).toBe('files.example.test'); expect(requests[1]!.headers.authorization).toBeUndefined();
  } finally { await rm(directory, {recursive:true,force:true}); }
});

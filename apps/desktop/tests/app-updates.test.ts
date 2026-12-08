import { expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { APP_INSTALLATION_ERROR, AppUpdateUserError, AppUpdates, appUpdateSource, GitHubUpdateAuthorizationRequired, type AppUpdater, type AppUpdateState } from '../src/app-updates';
const source = { provider: 'github' as const, host: 'git.example.test', owner: 'team', repo: 'worka' };
function fixture(initial?: AppUpdateState) {
  const calls: string[] = [], downloadTargets: string[] = [], versions: Array<string | undefined> = [], updaters: FakeUpdater[] = [];
  let hostVersion = '1.0.0';
  let saved = structuredClone(initial), download: Promise<unknown> = Promise.resolve(), busy = true, edition = 'internal', available = true, latest = '1.2.0';
  class FakeUpdater extends EventEmitter implements AppUpdater {
    autoDownload = true; autoInstallOnAppQuit = true; allowPrerelease = true;
    constructor(readonly version = latest) { super(); }
    async checkForUpdates() { calls.push('check'); return { isUpdateAvailable: available, updateInfo: { version: this.version, workaEdition: edition } }; }
    async downloadUpdate() { calls.push('download'); downloadTargets.push(this.version); await download; }
    quitAndInstall() { calls.push('install'); }
  }
  const make = (signed = true) => new AppUpdates(signed ? source : undefined, '1.0.0', 'internal', async method => {
    calls.push(method); if (method !== 'activity') throw new Error('App must not call the note queue'); return { active: busy, workaVersion: hostVersion };
  }, (_source, version) => { versions.push(version); const updater = new FakeUpdater(version); updaters.push(updater); return updater; }, () => {}, {
    load: async () => structuredClone(saved), save: async value => { saved = structuredClone(value); },
  });
  const app = make();
  const accept = async () => { await app.check(); return app.prepare((await app.view()).target); };
  return { app, accept, make, calls, versions, downloadTargets, updaters, state: () => structuredClone(saved), id: () => saved!.intent!.id,
    setDownload(value: Promise<unknown>) { download = value; }, setEdition(value: string) { edition = value; }, setAvailable(value: boolean) { available = value; }, setBusy(value: boolean) { busy = value; }, setLatest(value: string) { latest = value; }, setHostVersion(value: string) { hostVersion = value; } };
}
test('checks coalesce without downloading or writing note queue state; ordinary Quit cannot install', async () => {
  const f = fixture(); await Promise.all([f.app.check(), f.app.check()]);
  expect(f.calls).toEqual(['check']); expect(f.state()?.offer).toMatchObject({ target: '1.2.0', status: 'available' });
  expect(f.updaters[0]).toMatchObject({ autoDownload: false, autoInstallOnAppQuit: false, allowPrerelease: false });
});
test('one durable intent pins its target through a newer offer and waits for idle', async () => {
  const f = fixture(); let finish!: () => void; f.setDownload(new Promise<void>(done => { finish = done; }));
  await Promise.all([f.accept(), f.accept()]); await new Promise(done => setTimeout(done, 0));
  const id = f.id(); f.setLatest('1.3.0'); await f.app.check(); expect(f.state()?.intent?.version).toBe('1.2.0');
  expect(f.calls.filter(call => call === 'download')).toHaveLength(1); finish();
  await expect(f.app.prepared(id)).rejects.toThrow('任务'); f.setBusy(false);
  const prepared = await f.app.prepared(id); expect(prepared?.version).toBe('1.2.0'); await prepared!.install(); await prepared!.install();
  expect(f.calls.filter(call => call === 'install')).toHaveLength(1);
});
test('download failure ends its attempt and an explicit retry preserves the old App', async () => {
  const f = fixture(); let fail!: (error: Error) => void; f.setDownload(new Promise((_done, reject) => { fail = reject; }));
  await f.accept(); fail(new Error('download unavailable')); f.setBusy(false);
  await expect(f.app.prepared(f.id())).rejects.toThrow('未下载完成');
  expect(await f.app.view()).toMatchObject({ status: 'failed', error: '下载更新失败，旧版仍可用。', target: '1.2.0' }); expect(f.state()?.intent).toBeUndefined(); expect(f.calls).not.toContain('install');
  f.setDownload(Promise.resolve()); await f.accept(); expect((await f.app.prepared(f.id()))?.version).toBe('1.2.0');
});
test('a paused download never grants installation and a restarted parent resumes the same target', async () => {
  const f = fixture(); let finish!: () => void; f.setDownload(new Promise<void>(done => { finish = done; }));
  await f.accept(); const id = f.id(); await f.app.pause(); finish(); f.setBusy(false);
  await expect(f.app.prepared(id)).rejects.toThrow('任务'); expect(f.calls).not.toContain('install');
  const restarted = f.make(); expect(await restarted.view()).toMatchObject({ target: '1.2.0', paused: true });
  f.setDownload(Promise.resolve()); await restarted.prepare('1.2.0'); expect((await restarted.prepared(id))?.version).toBe('1.2.0');
});
test('native parent completes accepted work without a renderer and success clears only App intent', async () => {
  const f = fixture(); await f.accept(); await expect(f.app.prepared(f.id())).rejects.toThrow('任务');
  let installs = 0; const install = async (id: string) => { installs++; (await f.app.prepared(id))!.install(); };
  expect(await f.app.advance(install)).toBe(true); expect(installs).toBe(0); f.setBusy(false);
  expect(await f.app.advance(install)).toBe(true); expect(installs).toBe(1); await f.app.complete();
  expect(f.state()?.intent).toBeUndefined(); expect(await f.app.view()).toMatchObject({ status: 'completed' });
});
test('edition mismatch rejects both discovery and a restored fixed download', async () => {
  const f = fixture({ intent: { id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', version: '1.2.0', status: 'downloading' } }); f.setEdition('external'); f.setBusy(false);
  expect((await f.app.check()).error).toBeUndefined(); // Existing accepted target remains the displayed state.
  await f.app.resume(); await expect(f.app.prepared('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa')).rejects.toThrow('未下载完成');
  expect(await f.app.view()).toMatchObject({ status: 'failed', error: 'App 更新版本类型不匹配' }); expect(f.calls).not.toContain('download');
});
test('staged-out releases are not offered, while accepted targets survive rollout changes', async () => {
  const f = fixture(); f.setAvailable(false); expect((await f.app.check()).target).toBeUndefined(); expect(f.calls).not.toContain('download');
  f.setAvailable(true); await f.accept(); f.setAvailable(false); await f.app.check(); expect((await f.app.view()).target).toBe('1.2.0');
});
test('unsigned Apps require one official installation and cannot create an updater', async () => {
  const f = fixture(), app = f.make(false); expect((await app.check()).error).toContain('正式版 App');
  await expect(app.prepare()).rejects.toThrow('正式版 App'); expect(f.updaters).toHaveLength(0); expect(f.state()?.intent).toBeUndefined();
});
test('missing private GitHub credentials produce an actionable status without exposing a secret', async () => {
 const f=fixture(); let saved:AppUpdateState|undefined;
 const app=new AppUpdates({...source,requiresAuth:true},'1.0.0','internal',async()=>({}),()=>{throw new GitHubUpdateAuthorizationRequired();},()=>{}, {load:async()=>undefined,save:async value=>{saved=value;}});
 expect(await app.check()).toMatchObject({status:'failed',authorizationRequired:true,error:'请先设置 GitHub 私有更新源的读取授权。'});
 expect(JSON.stringify(saved)).not.toContain('test-token');
 expect(await app.prepare()).toMatchObject({authorizationRequired:true}); expect(f.calls).not.toContain('download');
});
test('private feed failures preserve the option to replace a credential without asserting the cause', async () => {
 const app=new AppUpdates({...source,requiresAuth:true},'1.0.0','internal',async()=>({}),()=>{throw new Error('404 fixture-secret');},()=>{}, {load:async()=>undefined,save:async()=>{}});
 const view=await app.check();
 expect(view).toMatchObject({status:'failed',authorizationRequired:true,error:'暂时无法读取 GitHub 更新，请检查网络、仓库或读取授权。'});
 expect(JSON.stringify(view)).not.toContain('fixture-secret');
});
test('updater error events cannot write a credential-bearing error into logs', async () => {
 const emitter=Object.assign(new EventEmitter(),{autoDownload:false,autoInstallOnAppQuit:false,allowPrerelease:false,checkForUpdates:async()=>null,downloadUpdate:async()=>{},quitAndInstall:()=>{}}) as AppUpdater;
 const logs:string[]=[];
 const app=new AppUpdates(source,'1.0.0','internal',async()=>({}),()=>emitter,value=>logs.push(value),{load:async()=>undefined,save:async()=>{}});
 await app.check();(emitter as unknown as EventEmitter).emit('error',new Error('fixture-secret'));
 expect(logs).toEqual(['App update: updater reported an error']);expect(JSON.stringify(logs)).not.toContain('fixture-secret');
});
test('download errors from non-private sources never persist or display a credential', async () => {
 const f=fixture();let fail!:(error:Error)=>void;f.setDownload(new Promise((_resolve,reject)=>{fail=reject;}));
 await f.accept();fail(new Error('fixture-secret'));f.setBusy(false);
 await expect(f.app.prepared(f.id())).rejects.toThrow('未下载完成');
 expect(await f.app.view()).toMatchObject({status:'failed',error:'下载更新失败，旧版仍可用。'});
 expect(JSON.stringify(f.state())).not.toContain('fixture-secret');
});
test('rechecking updated credentials releases a pinned failed intent without installing automatically', async () => {
 const id='aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
 const f=fixture({intent:{id,version:'1.2.0',status:'failed',authorizationRequired:true,error:'授权失效'}});
 const result=await f.app.check();
 expect(result).toMatchObject({status:'failed',target:'1.2.0',error:'授权已更新，请继续更新。'});
 expect(result.authorizationRequired).toBeUndefined();expect(f.calls).not.toContain('download');expect(f.calls).not.toContain('install');
});
test('edition sources reject embedded credentials and path injection, including on github.com', () => {
  expect(appUpdateSource(source, 'internal')).toEqual(source);
  expect(appUpdateSource({...source, host: 'github.com'}, 'internal').host).toBe('github.com');
  for (const bad of [{ ...source, host: 'user:secret@git.example.test' }, { ...source, repo: '../other' }]) expect(() => appUpdateSource(bad, 'internal')).toThrow();
});

test('a newer independently installed Worka cannot be downgraded by an older App target', async () => {
  const f = fixture(); f.setHostVersion('1.3.0'); await expect(f.accept()).rejects.toThrow('不能降级'); expect(f.state()?.intent).toBeUndefined(); expect(f.calls).not.toContain('download');
});

test('startup after journal commit reconciles the installed target without another download or install', async () => {
 const f = fixture({ intent: { id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', version: '1.0.0', status: 'ready' } });
 expect((await f.app.view()).status).toBe('ready'); // Merely loading is not a health confirmation.
 await f.app.reconcileInstalled(); expect(await f.app.view()).toMatchObject({ current: '1.0.0', status: 'completed' }); expect(f.state()?.intent).toBeUndefined();
 expect(await f.app.advance(async () => { throw new Error('must not install twice'); })).toBe(false); expect(f.calls).not.toContain('download');
});

test('a healthy newer installed App supersedes an older accepted target without downloading a downgrade', async () => {
 const f = fixture({ intent: { id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', version: '0.9.0', status: 'ready' } });
 await f.app.reconcileInstalled(); expect((await f.app.view()).status).toBe('completed'); expect(f.state()?.intent).toBeUndefined(); expect(f.calls).not.toContain('download');
});

test('installation errors never expose updater details to callers', async () => {
  const asyncFailure = fixture(); asyncFailure.setBusy(false); await asyncFailure.accept();
  const prepared = await asyncFailure.app.prepared(asyncFailure.id());
  let observed: Error | undefined;
  await prepared!.install(error => { observed = error; });
  asyncFailure.updaters.at(-1)!.emit('error', new Error('fixture-secret'));
  expect(observed?.message).toBe(APP_INSTALLATION_ERROR);
  expect(String(observed)).not.toContain('fixture-secret');

  const syncFailure = fixture(); syncFailure.setBusy(false); await syncFailure.accept();
  const syncPrepared = await syncFailure.app.prepared(syncFailure.id());
  syncFailure.updaters.at(-1)!.quitAndInstall = () => { throw new Error('fixture-secret'); };
  let thrown: unknown; try { await syncPrepared!.install(); } catch (error) { thrown = error; }
  expect(thrown).toBeInstanceOf(Error);
  expect((thrown as Error).message).toBe(APP_INSTALLATION_ERROR);
  expect(String(thrown)).not.toContain('fixture-secret');
});

test('private source security and disk failures do not mislead users about authorization', async () => {
 for (const message of ['更新签名或制品校验失败，已停止更新。','磁盘可用空间不足，请清理后重试。','请先将 Worka 移到可写目录（如“应用程序”）后重试。'] as const) {
  const app=new AppUpdates({...source,requiresAuth:true},'1.0.0','internal',async()=>({}),()=>{throw new AppUpdateUserError(message);},()=>{},{load:async()=>undefined,save:async()=>{}});
  const result=await app.check();expect(result.error).toBe(message);expect(result.authorizationRequired).toBeUndefined();
 }
});

test('a failed download releases the target across pause and restart; a newer offer needs a new click', async () => {
  const f = fixture(); let fail!: (error: Error) => void;
  f.setDownload(new Promise((_resolve, reject) => { fail = reject; })); f.setBusy(false);
  await f.accept(); const oldId = f.id(), failed = f.app.prepared(oldId); fail(new Error('removed release'));
  await expect(failed).rejects.toThrow('未下载完成'); expect(f.state()?.intent).toBeUndefined();
  f.setLatest('1.3.0'); expect(await f.app.check()).toMatchObject({ target: '1.3.0', status: 'available' });
  await f.app.pause(); const restarted = f.make();
  expect(await restarted.resume()).toMatchObject({ target: '1.3.0', status: 'available' });
  expect(await restarted.advance(async () => { throw new Error('old consent cannot install'); })).toBe(false);
  expect(await restarted.prepare('1.2.0')).toMatchObject({ target: '1.3.0', status: 'available' });
  expect(await restarted.prepare()).toMatchObject({ target: '1.3.0', status: 'available' });
  expect(f.state()?.intent).toBeUndefined(); expect(f.downloadTargets).toEqual(['1.2.0']);
  f.setDownload(Promise.resolve()); await Promise.all([restarted.prepare('1.3.0'), restarted.prepare('1.3.0')]);
  const nextId = f.id(); expect(nextId).not.toBe(oldId);
  const prepared = await restarted.prepared(nextId); expect(prepared?.version).toBe('1.3.0');
  await prepared!.install(); await prepared!.install();
  expect(f.downloadTargets).toEqual(['1.2.0', '1.3.0']); expect(f.calls.filter(call => call === 'install')).toHaveLength(1);
});

test('a late failed download cannot overwrite a newer discovery or its error', async () => {
  for (const newerDiscovery of ['offer', 'error'] as const) {
    const f = fixture(); let fail!: (error: Error) => void;
    f.setDownload(new Promise((_resolve, reject) => { fail = reject; })); f.setBusy(false);
    await f.accept(); await new Promise(done => setTimeout(done, 0)); const pending = f.app.prepared(f.id());
    if (newerDiscovery === 'offer') f.setLatest('1.3.0'); else f.setEdition('external');
    await f.app.check(); const offer = f.state()!.offer!;
    fail(new Error('old download failed')); await expect(pending).rejects.toThrow('未下载完成');
    expect(f.state()?.intent).toBeUndefined(); expect(await f.app.view()).toEqual(offer);
    expect(await f.app.advance(async () => { throw new Error('must wait for consent'); })).toBe(false);
    expect(f.downloadTargets).toEqual(['1.2.0']);
  }
});

test('acceptance uses the displayed version without discovering and installing a different latest', async () => {
  const f = fixture(); f.setBusy(false);
  expect(await f.app.check()).toMatchObject({ target: '1.2.0' }); f.setLatest('1.3.0');
  await f.app.prepare('1.2.0'); expect((await f.app.prepared(f.id()))?.version).toBe('1.2.0');
  expect(f.versions).toEqual([undefined, '1.2.0']); expect(f.downloadTargets).toEqual(['1.2.0']);
});

test('unknown or stale acceptance only refreshes discovery and never starts a download', async () => {
  const f = fixture(); await f.app.prepare('1.2.0'); expect(f.calls).toEqual([]);
  await f.app.check(); f.setLatest('1.3.0'); await f.app.check();
  for (const target of [undefined, '1.2.0', '9.0.0']) {
    expect(await f.app.prepare(target)).toMatchObject({ target: '1.3.0', status: 'available' });
  }
  expect(f.state()?.intent).toBeUndefined(); expect(f.downloadTargets).toEqual([]);
});

test('installation failure remains tied to its accepted target through discovery and restart', async () => {
  const f = fixture(); f.setBusy(false); await f.accept(); const id = f.id();
  await f.app.prepared(id); await f.app.failed(APP_INSTALLATION_ERROR); f.app.discard(id);
  f.setLatest('1.3.0'); await f.app.check();
  const restarted = f.make(); expect(await restarted.resume()).toMatchObject({ target: '1.2.0', status: 'failed' });
  expect(await restarted.prepare('1.3.0')).toMatchObject({ target: '1.2.0', status: 'failed' });
  expect(f.id()).toBe(id); expect(f.downloadTargets).toEqual(['1.2.0']);
  await restarted.prepare('1.2.0'); expect((await restarted.prepared(id))?.version).toBe('1.2.0');
  expect(f.id()).toBe(id); expect(f.downloadTargets).toEqual(['1.2.0', '1.2.0']);
});

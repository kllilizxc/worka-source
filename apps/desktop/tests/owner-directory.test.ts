import { expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DesktopOwnerDirectory, officialCloudWorkspace, parseCloudDirectory, type DirectoryPorts } from '../src/owner-directory';
import type { OwnerShellMethod } from '../../../src/web/owner-navigation-adapter';
const workspace = '01234567-1234-5678-9abc-0123456789ab';
const origin = `https://${workspace}.workspaces.wor-ka.top`;
const source = { id: `cloud-${workspace}`, name: '云端', kind: 'cloud' as const, origin, entryUrl: `https://cloud.wor-ka.top/enter?workspace=${workspace}` };
const catalog = (instanceId = 'instance-1') => ({ desktopProtocolVersion: 1, instanceId, desktops: [{ id: 'same', name: '我的桌面', archived: false }] });
const envelope = (method: OwnerShellMethod, input: Record<string, unknown> = {}) => ({ version: 1 as const, requestId: crypto.randomUUID(), method, input });
test('cloud source metadata has an exact authenticated origin and target, no wildcard trust', () => {
  expect(parseCloudDirectory({ version: 1, sources: [source] })).toEqual([source]);
  const edgeSource = { ...source, origin: 'https://edge-node-01.relay.wor-ka.top' };
  expect(parseCloudDirectory({ version: 1, sources: [edgeSource] })).toEqual([edgeSource]);
  for (const altered of [{ origin: origin + '.evil.test' }, { origin: 'https://relay.wor-ka.top' }, { origin: origin + '/' }, { entryUrl: 'https://evil.test/enter?workspace=' + workspace }, { entryUrl: source.entryUrl + '&token=secret' }, { id: 'cloud-other' }, { kind: 'local' }]) expect(() => parseCloudDirectory({ version: 1, sources: [{ ...source, ...altered }] })).toThrow();
  expect(officialCloudWorkspace('https://' + '-'.repeat(36) + '.workspaces.wor-ka.top')).toBe(false);
});
test('new profile stays unchosen; authorized cloud is flat with local and restores same target without secrets', async () => {
  const root = await mkdtemp(join(tmpdir(), 'worka-owner-directory-')); const path = join(root, 'sources.json');
  const calls: { url: string; options: RequestInit }[] = [], navigations: string[] = [];
  let emptyLocal = true, instance = 'instance-1';
  const ports: DirectoryPorts = {
    localOrigin: () => 'http://127.0.0.1:9999',
    async fetch(url, options) { calls.push({ url, options }); return Response.json(url.endsWith('/api/desktop-sources') ? { version: 1, sources: [source] } : url.startsWith('http:') && emptyLocal ? { ...catalog('local-instance'), desktops: [] } : catalog(instance)); },
    async navigate(url) { navigations.push(url); }, async authenticate() { return origin + '/workbench/'; },
  };
  try {
    const directory = new DesktopOwnerDirectory(path, ports); await directory.restore();
    expect(directory.bootstrap(ports.localOrigin() + '/workbench/')).toEqual({});
    expect(await directory.migrateExistingLocal()).toBeUndefined();
    const connected = await directory.request(envelope('connections.connect', { kind: 'cloud' }));
    expect(connected.ok).toBe(true); expect(connected.data).toEqual({ connectionId: source.id });
    expect(directory.sources().map(row => row.kind)).toEqual(['local', 'cloud']);
    const opened = await directory.request(envelope('desktops.open', { connectionId: source.id, desktopId: 'same' }));
    expect(opened.ok).toBe(true); expect(navigations).toEqual([origin + '/workbench/?desktop=same']);
    const saved = await readFile(path, 'utf8'); expect(saved).not.toMatch(/cookie|token|secret/i);
    const restored = new DesktopOwnerDirectory(path, ports); await restored.restore();
    expect(restored.resumeUrl()).toBe(origin + '/workbench/?desktop=same');
    await restored.resumeTarget();
    expect(restored.bootstrap(origin + '/workbench/')).toEqual({ connectionId: source.id, desktopId: 'same' });
    expect(restored.isAdmittedDocument(origin + '/workbench/notes/a/view/')).toBe(false);
    expect(restored.isAdmittedDocument('https://evil.test/workbench/')).toBe(false);
    expect(calls.every(call => call.options.redirect === 'error' && call.options.credentials === 'include')).toBe(true);
    instance = 'replaced'; expect((await restored.request(envelope('desktops.list', { connectionId: source.id }))).ok).toBe(false);
    emptyLocal = false;
  } finally { await rm(root, { recursive: true, force: true }); }
});
test('local-only App hides saved remote sources and preserves them for external builds', async () => {
  const root = await mkdtemp(join(tmpdir(), 'worka-owner-local-only-')), path = join(root, 'sources.json');
  const localOrigin = 'http://127.0.0.1:9999';
  const stored = { version: 1, sources: [{
    id: 'remote-old', name: 'Other computer', kind: 'remote', origin: 'https://computer.example',
    entryUrl: 'https://computer.example/pair', instanceId: 'remote-instance',
  }], current: { connectionId: 'remote-old', desktopId: 'same' } };
  const ports: DirectoryPorts = {
    localOrigin: () => localOrigin,
    async fetch(url) {
      if (!url.startsWith(localOrigin)) throw new Error('unexpected remote access');
      return Response.json(catalog('local-instance'));
    },
    async navigate() { throw new Error('unexpected navigation'); },
    async authenticate() { throw new Error('unexpected authentication'); },
  };
  try {
    await writeFile(path, JSON.stringify(stored));
    const internal = new DesktopOwnerDirectory(path, ports, { localOnly: true });
    await internal.restore();
    expect(internal.sources().map(row => row.kind)).toEqual(['local']);
    expect(await internal.resumeTarget()).toBe(localOrigin + '/workbench/');
    expect((await internal.request(envelope('connections.connect', { kind: 'local', link: 'https://computer.example/pair#invite' }))).ok).toBe(false);
    expect((await internal.request(envelope('desktops.list', { connectionId: 'remote-old' }))).ok).toBe(false);
    await internal.migrateExistingLocal();
    expect(internal.bootstrap(localOrigin + '/workbench/')).toEqual({ connectionId: 'local' });
    expect((await readFile(path, 'utf8'))).toContain('"remote-old"');
    const external = new DesktopOwnerDirectory(path, ports);
    await external.restore();
    expect(external.sources().map(row => row.kind)).toEqual(['local', 'remote']);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('fresh installation keeps the source chooser even if startup created a local desktop', async () => {
  const root = await mkdtemp(join(tmpdir(), 'worka-owner-first-run-')), path = join(root, 'sources.json');
  const ports: DirectoryPorts = {
    localOrigin: () => 'http://127.0.0.1:9999',
    async fetch() { return Response.json(catalog('local')); },
    async navigate() {},
    async authenticate() { throw new Error('unexpected authentication'); },
  };
  try {
    const first = new DesktopOwnerDirectory(path, ports); await first.restore();
    await first.requireFirstConnection();
    expect(await first.migrateExistingLocal()).toBeUndefined();
    expect(first.bootstrap(ports.localOrigin() + '/workbench/')).toEqual({});

    // Restarting before choosing must not silently migrate the host-created desktop.
    const restarted = new DesktopOwnerDirectory(path, ports); await restarted.restore();
    expect(await restarted.migrateExistingLocal()).toBeUndefined();
    expect(restarted.bootstrap(ports.localOrigin() + '/workbench/')).toEqual({});

    await restarted.chooseLocal();
    expect(restarted.bootstrap(ports.localOrigin() + '/workbench/')).toEqual({ connectionId: 'local' });
    expect(restarted.firstLocalModelSetupPending()).toBe(true);
    const chosen = new DesktopOwnerDirectory(path, ports); await chosen.restore();
    expect(chosen.firstLocalModelSetupPending()).toBe(true);
    expect(await chosen.migrateExistingLocal()).toEqual({ connectionId: 'local' });
    await chosen.finishFirstLocalModelSetup();
    const finished = new DesktopOwnerDirectory(path, ports); await finished.restore();
    expect(finished.firstLocalModelSetupPending()).toBe(false);
    expect(await finished.migrateExistingLocal()).toEqual({ connectionId: 'local' });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('opening a local desktop through the chooser also requests first model setup', async () => {
  const root = await mkdtemp(join(tmpdir(), 'worka-owner-first-remote-')), path = join(root, 'sources.json');
  const navigations: string[] = [];
  const ports: DirectoryPorts = {
    localOrigin: () => 'http://127.0.0.1:9999',
    async fetch() { return Response.json(catalog('local')); },
    async navigate(url) { navigations.push(url); },
    async authenticate() { throw new Error('unexpected authentication'); },
  };
  try {
    const directory = new DesktopOwnerDirectory(path, ports); await directory.requireFirstConnection();
    const result = await directory.request(envelope('desktops.open', { connectionId: 'local', desktopId: 'same' }));
    expect(result.ok).toBe(true);
    expect(navigations).toEqual([ports.localOrigin() + '/workbench/?desktop=same']);
    const restored = new DesktopOwnerDirectory(path, ports); await restored.restore();
    expect(restored.firstLocalModelSetupPending()).toBe(true);
    expect(await restored.migrateExistingLocal()).toEqual({ connectionId: 'local', desktopId: 'same' });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('existing local desktop bypasses first-entry chooser; failed cloud admission leaves it selected', async () => {
  const root = await mkdtemp(join(tmpdir(), 'worka-owner-migrate-')); const path = join(root, 'sources.json');
  const directory = new DesktopOwnerDirectory(path, { localOrigin: () => 'http://127.0.0.1:9999', async fetch(url) { return Response.json(url.endsWith('/api/desktop-sources') ? { version: 1, sources: [] } : catalog('local')); }, async navigate() {}, async authenticate() { return origin + '/workbench/'; } });
  try {
    await directory.restore(); expect(await directory.migrateExistingLocal()).toEqual({ connectionId: 'local', desktopId: 'same' });
    expect(directory.firstLocalModelSetupPending()).toBe(false);
    expect((await directory.request(envelope('connections.connect', { kind: 'cloud' }))).ok).toBe(false);
    expect(directory.sources()).toHaveLength(1); expect(directory.resumeUrl()).toBe('http://127.0.0.1:9999/workbench/?desktop=same');
  } finally { await rm(root, { recursive: true, force: true }); }
});
test('source-scoped page checkpoints survive restart and desktop handoffs without copying another origin', async () => {
  const root = await mkdtemp(join(tmpdir(), 'worka-owner-pages-')), path = join(root, 'sources.json');
  const navigations: string[] = [];
  const ports: DirectoryPorts = {
    localOrigin: () => 'http://127.0.0.1:9999',
    async fetch(url) { return Response.json(url.endsWith('/api/desktop-sources') ? {version:1,sources:[source]} : catalog(url.startsWith('http:') ? 'local' : 'instance-1')); },
    async navigate(url) { navigations.push(url); }, async authenticate() { return origin + '/workbench/'; },
  };
  try {
    const directory = new DesktopOwnerDirectory(path, ports);
    await directory.migrateExistingLocal();
    await directory.rememberLocation(ports.localOrigin() + '/workbench/?desktop=same#/notes/local/tasks/t/~/session/s?q=report');
    expect(directory.resumeUrl()).toEndWith('#/notes/local/tasks/t/~/session/s?q=report');
    await directory.request(envelope('connections.connect', {kind:'cloud'}));
    expect((await directory.request(envelope('desktops.open', {connectionId:source.id,desktopId:'same',href:'/notes/cloud/features/f'}))).ok).toBe(true);
    expect(navigations.at(-1)).toBe(origin + '/workbench/?desktop=same#/notes/cloud/features/f');
    await directory.rememberLocation(ports.localOrigin() + '/workbench/?desktop=same#/notes/forbidden/');
    expect(directory.resumeUrl()).toBe(origin + '/workbench/?desktop=same#/notes/cloud/features/f');
    expect((await directory.request(envelope('desktops.open', {connectionId:'local',desktopId:'same'}))).ok).toBe(true);
    expect(navigations.at(-1)).toEndWith('#/notes/local/tasks/t/~/session/s?q=report');
    const restored = new DesktopOwnerDirectory(path, ports); await restored.restore();
    expect(restored.resumeUrl()).toBe(directory.resumeUrl());
  } finally { await rm(root, {recursive:true,force:true}); }
});
test('a system notification opens only its configured source and retains the precise page or legacy notification identity', async () => {
  const root = await mkdtemp(join(tmpdir(), 'worka-owner-notification-'));
  const navigations: string[] = [];
  const directory = new DesktopOwnerDirectory(join(root, 'sources.json'), {
    localOrigin: () => 'http://127.0.0.1:9999', async fetch() { return Response.json(catalog('local')); },
    async navigate(url) { navigations.push(url); }, async authenticate() { throw new Error('notification never authenticates a new source'); },
  });
  try {
    await directory.migrateExistingLocal();
    expect((await directory.request(envelope('desktops.open', {connectionId:'local',href:'/notes/n/tasks/t/~/session/s?q=report'}))).ok).toBe(true);
    expect(navigations.at(-1)).toBe('http://127.0.0.1:9999/workbench/?desktop=same#/notes/n/tasks/t/~/session/s?q=report');
    expect((await directory.request(envelope('desktops.open', {connectionId:'local',notificationId:'legacy:notice'}))).ok).toBe(true);
    expect(new URL(navigations.at(-1)!).searchParams.get('notification')).toBe('legacy:notice');
    const count = navigations.length;
    for (const input of [{connectionId:'unknown',href:'/notes/n/'},{connectionId:'local',href:'https://evil.test/workbench/#/notes/n/'},{connectionId:'local',href:'//evil.test/notes/n/'}]) {
      expect((await directory.request(envelope('desktops.open', input))).ok).toBe(false);
    }
    expect(navigations).toHaveLength(count);
  } finally { await rm(root, {recursive:true,force:true}); }
});
test('cancelled admission cannot register a late successful auth result', async () => {
  const root = await mkdtemp(join(tmpdir(), 'worka-owner-cancel-')); let finish!: (value: string) => void;
  const directory = new DesktopOwnerDirectory(join(root, 'sources.json'), { localOrigin: () => 'http://127.0.0.1:9999', async fetch(url) { return Response.json(url.endsWith('/api/desktop-sources') ? { version: 1, sources: [source] } : catalog()); }, async navigate() {}, authenticate: () => new Promise(resolve => { finish = resolve; }) });
  try {
    const request = envelope('connections.connect', { kind: 'cloud' }); const result = directory.request(request); directory.cancel(request.requestId); finish(origin + '/workbench/');
    expect((await result).ok).toBe(false); expect(directory.sources()).toHaveLength(1);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('checkout navigation accepts only exact HTTPS origins declared by authenticated portal metadata', async () => {
  const { checkoutOrigins } = await import('../src/owner-directory');
  expect(checkoutOrigins({ version: 1, checkoutOrigins: ['https://pay.example'] })).toEqual(['https://pay.example']);
  for (const origin of ['http://pay.example', 'https://pay.example/checkout', 'https://user:pass@pay.example', 'javascript:alert(1)']) expect(() => checkoutOrigins({ version: 1, checkoutOrigins: [origin] })).toThrow();
  expect(() => checkoutOrigins({ checkoutOrigins: ['https://pay.example'] })).toThrow();
});

test('restored source identity mismatch fails closed before any bridge admission', async () => {
  const { writeFile } = await import('node:fs/promises'); const root = await mkdtemp(join(tmpdir(), 'worka-owner-pin-')), path = join(root, 'sources.json');
  await writeFile(path, JSON.stringify({ version: 1, sources: [{ ...source, instanceId: 'original-instance' }], current: { connectionId: source.id, desktopId: 'same' } }));
  const directory = new DesktopOwnerDirectory(path, { localOrigin: () => 'http://127.0.0.1:9999', async fetch() { return Response.json(catalog('replaced-instance')); }, async navigate() {}, async authenticate() { throw new Error('must not authenticate silently'); } });
  try { await directory.restore(); expect(directory.isAdmittedDocument(origin + '/workbench/')).toBe(false); await expect(directory.resumeTarget()).rejects.toThrow('身份已变化'); expect(directory.isAdmittedDocument(origin + '/workbench/')).toBe(false); expect(directory.bootstrap(origin + '/workbench/')).toBeUndefined(); }
  finally { await rm(root, { recursive: true, force: true }); }
});

test('local cookie is primed on its process-owned origin after host restart without changing the visible cloud desk', async () => {
  const root = await mkdtemp(join(tmpdir(), 'worka-owner-local-cookie-')); const calls: string[] = []; let ready = false;
  const directory = new DesktopOwnerDirectory(join(root, 'sources.json'), { localOrigin: () => 'http://127.0.0.1:9999', async fetch(url) { calls.push(url); if (url.endsWith('/workbench/')) { ready = true; return new Response('<html>local</html>'); } return ready ? Response.json(catalog('local')) : new Response(null, { status: 401 }); }, async navigate() { throw new Error('no navigation'); }, async authenticate() { throw new Error('no authentication'); } });
  try { expect((await directory.catalog('local')).instanceId).toBe('local'); expect(calls).toEqual(['http://127.0.0.1:9999/workbench/desktops', 'http://127.0.0.1:9999/workbench/', 'http://127.0.0.1:9999/workbench/desktops']); }
  finally { await rm(root, { recursive: true, force: true }); }
});

for (const failure of ['failed', 'cancelled']) test(`${failure} document navigation preserves the previously completed target`, async () => {
  const root = await mkdtemp(join(tmpdir(), 'worka-owner-open-')); let finish!: () => void, fail!: (error: Error) => void; let started!: () => void;
  const loading = new Promise<void>((resolve, reject) => { finish = resolve; fail = reject; }), began = new Promise<void>(resolve => { started = resolve; });
  const directory = new DesktopOwnerDirectory(join(root, 'sources.json'), { localOrigin: () => 'http://127.0.0.1:9999', async fetch() { return Response.json({ ...catalog('local'), desktops: [{ id: 'same', name: '原桌面', archived: false }, { id: 'next', name: '另一个', archived: false }] }); }, async navigate() { started(); await loading; }, async authenticate() { throw new Error('unused'); } });
  try {
    await directory.migrateExistingLocal(); const request = envelope('desktops.open', { connectionId: 'local', desktopId: 'next' }); const result = directory.request(request); await began;
    expect(directory.bootstrap('http://127.0.0.1:9999/workbench/?desktop=next')).toEqual({ connectionId: 'local', desktopId: 'next' });
    if (failure === 'failed') fail(new Error('load failed')); else { directory.cancel(request.requestId); finish(); }
    expect((await result).ok).toBe(false); expect(directory.resumeUrl()).toBe('http://127.0.0.1:9999/workbench/?desktop=same');
  } finally { finish(); await rm(root, { recursive: true, force: true }); }
});

test('remote reauthorization requires a fresh same-origin invitation and keeps the original desktop', async () => {
  const { writeFile } = await import('node:fs/promises'); const root = await mkdtemp(join(tmpdir(), 'worka-owner-reauth-')), path = join(root, 'sources.json'); const seen: string[] = [];
  await writeFile(path, JSON.stringify({ version: 1, sources: [{ id: 'remote-one', name: '电脑', kind: 'remote', origin: 'https://computer.example', entryUrl: 'https://computer.example/pair', instanceId: 'instance-1' }], current: { connectionId: 'remote-one', desktopId: 'original' } }));
  const directory = new DesktopOwnerDirectory(path, { localOrigin: () => 'http://127.0.0.1:9999', async fetch() { return Response.json(catalog()); }, async navigate() {}, async authenticate(url) { seen.push(url); return 'https://computer.example/workbench/'; } });
  try {
    await directory.restore(); expect((await directory.request(envelope('connections.authorize', { connectionId: 'remote-one' }))).ok).toBe(false); expect(seen).toEqual([]);
    expect((await directory.request(envelope('connections.authorize', { connectionId: 'remote-one', link: 'https://other.example/pair#invite' }))).ok).toBe(false); expect(seen).toEqual([]);
    expect((await directory.request(envelope('connections.authorize', { connectionId: 'remote-one', link: 'https://computer.example/pair#invite' }))).ok).toBe(true);
    expect(seen).toEqual(['https://computer.example/pair?desktop=original#invite']);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('document navigation receives the same cancellation signal and ignores an early remember of its pending target', async () => {
  const root = await mkdtemp(join(tmpdir(), 'worka-owner-load-cancel-')); let passed: AbortSignal | undefined, finish!: () => void, started!: () => void;
  const loading = new Promise<void>(resolve => { finish = resolve; }), began = new Promise<void>(resolve => { started = resolve; });
  const directory = new DesktopOwnerDirectory(join(root, 'sources.json'), { localOrigin: () => 'http://127.0.0.1:9999', async fetch() { return Response.json({ ...catalog('local'), desktops: [{ id: 'same', name: '原桌面', archived: false }, { id: 'next', name: '另一个', archived: false }] }); }, async navigate(_url, signal) { passed = signal; started(); await loading; }, async authenticate() { throw new Error('unused'); } });
  try {
    await directory.migrateExistingLocal(); const request = envelope('desktops.open', { connectionId: 'local', desktopId: 'next' }); const result = directory.request(request); await began;
    expect((await directory.request(envelope('desktops.remember', { connectionId: 'local', desktopId: 'next' }))).ok).toBe(true);
    expect(directory.bootstrap('http://127.0.0.1:9999/workbench/?desktop=same')?.desktopId).toBe('same');
    directory.cancel(request.requestId); expect(passed?.aborted).toBe(true); finish(); expect((await result).ok).toBe(false);
  } finally { finish(); await rm(root, { recursive: true, force: true }); }
});

test('phone discovery preference survives local port changes without storing credentials', async () => {
  const root = await mkdtemp(join(tmpdir(), 'worka-owner-phone-pref-')), path = join(root, 'sources.json');
  const ports: DirectoryPorts = { localOrigin: () => 'http://127.0.0.1:9999', async fetch() { return Response.json(catalog()); }, async navigate() {}, async authenticate() { throw new Error('unused'); } };
  try {
    const first = new DesktopOwnerDirectory(path, ports); await first.rememberPhoneDiscovery('dismissed');
    const next = new DesktopOwnerDirectory(path, { ...ports, localOrigin: () => 'http://127.0.0.1:10000' }); await next.restore();
    expect(next.phoneDiscovery()).toBe('dismissed'); expect(next.local().origin).toBe('http://127.0.0.1:10000');
  } finally { await rm(root, { recursive: true, force: true }); }
});

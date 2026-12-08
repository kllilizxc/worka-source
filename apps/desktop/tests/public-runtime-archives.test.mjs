import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { cachePublicRuntimeArchives, planPublicRuntimeArchives, publicRuntimePackageSources, stagePublicRuntimeArchives } from '../scripts/public-runtime-archives.mjs';

const names = ['relay-dsh-plugin-codex', 'relay-dsh-plugin-claude', 'relay-dsh-plugin-session-import'];
function fixture(bytes = Buffer.from('test archive'), selected = names) {
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const integrity = `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
  const dependencies = Object.fromEntries(selected.map(name => [name, '1.0.0-worka.1']));
  const lock = { lockfileVersion: 3, packages: { '': { dependencies } } };
  for (const name of selected) lock.packages[`node_modules/${name}`] = {
    version: dependencies[name], resolved: `file:packages/${sha256}.tgz`, integrity,
  };
  return { bytes, lock, sha256 };
}
async function directory(t) {
  const dir = await mkdtemp(resolve(tmpdir(), 'public-archives-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
function firstEntry(lock) { return lock.packages[`node_modules/${names[0]}`]; }
function publicRelease(archive, bytes) {
  return { tag_name: `v${archive.version}`, draft: false, prerelease: true, assets: [{
    name: `${archive.sha256}.tgz`, id: 123, state: 'uploaded', size: bytes.length,
    url: 'https://untrusted.invalid/asset', browser_download_url: 'https://untrusted.invalid/download',
  }] };
}

test('plans all three pinned repositories without mutating the lock', () => {
  const { lock, sha256 } = fixture();
  const before = JSON.stringify(lock);
  const plan = planPublicRuntimeArchives(lock);
  assert.equal(plan.length, 3);
  for (const [index, archive] of plan.entries()) {
    assert.equal(archive.url, `https://github.com/kllilizxc/${names[index]}/releases/download/v1.0.0-worka.1/${sha256}.tgz`);
    assert.equal(archive.relativePath, `packages/${sha256}.tgz`);
  }
  assert.equal(JSON.stringify(lock), before);
});

test('registry, Worka payload, and bundled entries need no archive fallback', () => {
  const lock = { packages: { '': {}, 'node_modules/registry': { resolved: 'https://registry.npmjs.org/x.tgz' },
    'node_modules/@realiz3r/worka': { resolved: 'file:./worka', link: true },
    'node_modules/relay-dsh-plugin-codex/node_modules/relay-dsh-plugin-session-import': { inBundle: true } } };
  assert.deepEqual(planPublicRuntimeArchives(lock), []);
});

test('rejects a missing lock root', () => {
  assert.throws(() => planPublicRuntimeArchives({}), /no root package/);
});

test('rejects missing integrity and version drift before networking', () => {
  const { lock } = fixture();
  delete firstEntry(lock).integrity;
  assert.throws(() => planPublicRuntimeArchives(lock), /SHA-512/);
  const changed = fixture().lock;
  firstEntry(changed).version = '2.0.0';
  assert.throws(() => planPublicRuntimeArchives(changed), /exact root pin/);
});

test('rejects moving versions even when the root agrees', () => {
  const { lock } = fixture();
  firstEntry(lock).version = lock.packages[''].dependencies[names[0]] = 'latest';
  assert.throws(() => planPublicRuntimeArchives(lock), /exact root pin/);
});

test('rejects unknown, nested, traversing, and absolute local sources', () => {
  for (const source of ['file:packages/../../secret.tgz', 'file:/tmp/private.tgz', 'file:./packages/not-a-hash.tgz']) {
    const { lock } = fixture();
    firstEntry(lock).resolved = source;
    assert.throws(() => planPublicRuntimeArchives(lock), /Unpublished local/);
  }
  for (const key of ['node_modules/not-approved', 'node_modules/parent/node_modules/relay-dsh-plugin-codex']) {
    const { lock } = fixture();
    lock.packages[key] = { ...firstEntry(lock) };
    assert.throws(() => planPublicRuntimeArchives(lock), /Unpublished local/);
  }
});

test('downloads anonymously, verifies, and stages under the lock-relative name', async t => {
  const dir = await directory(t), { lock, bytes } = fixture(undefined, [names[0]]);
  const plan = planPublicRuntimeArchives(lock);
  const cached = await cachePublicRuntimeArchives(plan, resolve(dir, 'cache'), { fetch: async (url, init) => {
    assert.equal(url, plan[0].url);
    assert.equal(init.credentials, 'omit');
    assert.equal(init.headers, undefined);
    assert.ok(init.signal instanceof AbortSignal);
    return new Response(bytes);
  } });
  const runtime = resolve(dir, 'runtime');
  await mkdir(resolve(runtime, 'packages'), { recursive: true });
  await writeFile(resolve(runtime, 'packages/old.tgz'), 'old');
  await rm(resolve(runtime, 'packages'), { recursive: true });
  await stagePublicRuntimeArchives(cached, runtime);
  assert.deepEqual(await readFile(resolve(runtime, plan[0].relativePath)), bytes);
  assert.equal((await readdir(resolve(runtime, 'packages'))).length, 1);
});

test('gateway failures use the same pinned public Release asset API anonymously', async t => {
  for (const status of [500, 502, 503, 504]) {
    const dir = await directory(t), { lock, bytes, sha256 } = fixture(undefined, [names[0]]);
    const plan = planPublicRuntimeArchives(lock), api = `https://api.github.com/repos/${plan[0].repository}/releases`;
    const requested = [], accepts = [];
    let cancelled = false;
    const cached = await cachePublicRuntimeArchives(plan, dir, { fetch: async (url, init) => {
      requested.push(url); accepts.push(init.headers?.Accept);
      assert.equal(init.credentials, 'omit');
      assert.deepEqual(Object.keys(init.headers ?? {}), requested.length === 1 ? [] : ['Accept']);
      assert.ok(init.signal instanceof AbortSignal);
      if (requested.length === 1) return new Response(new ReadableStream({ cancel() { cancelled = true; } }), { status });
      assert.equal(cancelled, true, 'the failed response is cancelled before the API request');
      if (requested.length === 2) return Response.json(publicRelease(plan[0], bytes));
      assert.equal(requested.length, 3);
      return new Response(bytes);
    } });
    assert.deepEqual(requested, [plan[0].url, `${api}/tags/v${plan[0].version}`, `${api}/assets/123`]);
    assert.deepEqual(accepts, [undefined, 'application/vnd.github+json', 'application/octet-stream']);
    assert.deepEqual(await readFile(cached[0].cachePath), bytes);
    assert.deepEqual(await readdir(dir), [`${sha256}.tgz`]);
    await cachePublicRuntimeArchives(plan, dir, { fetch: async () => { throw new Error('verified cache must work offline'); } });
  }
});

test('the API delivery rejects changed or ambiguous Release metadata before downloading', async t => {
  const invalid = [
    release => { release.tag_name = 'v2.0.0'; },
    release => { release.draft = true; },
    release => { delete release.draft; },
    release => { release.assets.push({ ...release.assets[0], id: 124 }); },
    release => { release.assets[0].name = 'another.tgz'; },
    ...[0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, '123'].map(id => release => { release.assets[0].id = id; }),
    release => { release.assets[0].state = 'starter'; },
    ...[0, -1, 1.5, 64 * 1024 * 1024 + 1].map(size => release => { release.assets[0].size = size; }),
  ];
  for (const mutate of invalid) {
    const dir = await directory(t), { lock, bytes } = fixture(undefined, [names[0]]);
    const plan = planPublicRuntimeArchives(lock), release = publicRelease(plan[0], bytes);
    mutate(release);
    let requests = 0;
    await assert.rejects(cachePublicRuntimeArchives(plan, dir, { fetch: async () => {
      if (++requests === 1) return new Response('Gateway Timeout', { status: 504 });
      assert.equal(requests, 2, 'invalid metadata must not reach an asset endpoint');
      return Response.json(release);
    } }), /does not match the locked tag, name or size/);
    assert.equal(requests, 2);
    assert.deepEqual(await readdir(dir), []);
  }
});

test('API metadata or asset failures stop without another fallback or a cache file', async t => {
  for (const failedRequest of [2, 3]) {
    const dir = await directory(t), { lock, bytes } = fixture(undefined, [names[0]]);
    const plan = planPublicRuntimeArchives(lock);
    let requests = 0, cancelled = 0;
    await assert.rejects(cachePublicRuntimeArchives(plan, dir, { fetch: async () => {
      requests++;
      assert.ok(requests <= failedRequest);
      if (requests === 1 || requests === failedRequest)
        return new Response(new ReadableStream({ cancel() { cancelled++; } }), { status: 504 });
      return Response.json(publicRelease(plan[0], bytes));
    } }), error => /HTTP 504/.test(error.message) && !/Publish the exact/.test(error.message));
    assert.equal(requests, failedRequest);
    assert.equal(cancelled, 2);
    assert.deepEqual(await readdir(dir), []);
  }
});

test('API bytes still require both pinned hashes with no recovery after a mismatch', async t => {
  for (const wrongSha512 of [false, true]) {
    const dir = await directory(t), { lock, bytes } = fixture(undefined, [names[0]]);
    const plan = planPublicRuntimeArchives(lock);
    if (wrongSha512) plan[0].integrity = `sha512-${Buffer.alloc(64).toString('base64')}`;
    let requests = 0;
    await assert.rejects(cachePublicRuntimeArchives(plan, dir, { fetch: async () => {
      if (++requests === 1) return new Response('Gateway Timeout', { status: 504 });
      if (requests === 2) return Response.json(publicRelease(plan[0], bytes));
      assert.equal(requests, 3);
      return new Response(wrongSha512 ? bytes : 'tampered');
    } }), /checksum mismatch/);
    assert.equal(requests, 3);
    assert.deepEqual(await readdir(dir), []);
  }
});

test('non-HTTPS responses and oversized API bodies fail without another request', async t => {
  for (const failedRequest of [1, 2, 3]) {
    const dir = await directory(t), { lock, bytes } = fixture(undefined, [names[0]]);
    const plan = planPublicRuntimeArchives(lock);
    let requests = 0, cancelled = 0;
    await assert.rejects(cachePublicRuntimeArchives(plan, dir, { fetch: async () => {
      requests++;
      if (requests === failedRequest) {
        const response = new Response(new ReadableStream({ cancel() { cancelled++; } }), { status: requests === 1 ? 504 : 200 });
        Object.defineProperty(response, 'url', { value: 'http://untrusted.invalid/archive' });
        return response;
      }
      if (requests === 1) return new Response('Gateway Timeout', { status: 504 });
      return Response.json(publicRelease(plan[0], bytes));
    } }), /redirected away from HTTPS/);
    assert.equal(requests, failedRequest);
    assert.equal(cancelled, 1);
    assert.deepEqual(await readdir(dir), []);
  }
  const dir = await directory(t), { lock, bytes } = fixture(undefined, [names[0]]);
  const plan = planPublicRuntimeArchives(lock);
  let requests = 0;
  await assert.rejects(cachePublicRuntimeArchives(plan, dir, { maxBytes: 1024, fetch: async () => {
    if (++requests === 1) return new Response('Gateway Timeout', { status: 504 });
    if (requests === 2) return Response.json(publicRelease(plan[0], bytes));
    assert.equal(requests, 3);
    return new Response(Buffer.alloc(1025));
  } }), /exceeds 1024 bytes/);
  assert.equal(requests, 3);
  assert.deepEqual(await readdir(dir), []);
});

test('a verified cache works offline, but corruption triggers a pinned re-download', async t => {
  const dir = await directory(t), { lock, bytes, sha256 } = fixture(undefined, [names[0]]);
  const plan = planPublicRuntimeArchives(lock);
  await cachePublicRuntimeArchives(plan, dir, { fetch: async () => new Response(bytes) });
  await cachePublicRuntimeArchives(plan, dir, { fetch: async () => { throw new Error('must not fetch'); } });
  await writeFile(resolve(dir, `${sha256}.tgz`), 'corrupt');
  let requests = 0;
  await cachePublicRuntimeArchives(plan, dir, { fetch: async () => { requests++; return new Response(bytes); } });
  assert.equal(requests, 1);
  assert.deepEqual(await readFile(resolve(dir, `${sha256}.tgz`)), bytes);
});

test('rejects a changed cache between verification and staging', async t => {
  const dir = await directory(t), { lock, bytes } = fixture(undefined, [names[0]]);
  const cached = await cachePublicRuntimeArchives(planPublicRuntimeArchives(lock), resolve(dir, 'cache'), { fetch: async () => new Response(bytes) });
  await writeFile(cached[0].cachePath, 'changed after download');
  await assert.rejects(stagePublicRuntimeArchives(cached, resolve(dir, 'runtime')), /checksum mismatch/);
  await assert.rejects(readFile(resolve(dir, 'runtime', cached[0].relativePath)), { code: 'ENOENT' });
});

test('rejects corrupt downloads and a SHA-512 mismatch with a correct SHA-256', async t => {
  const dir = await directory(t), { lock, bytes } = fixture(undefined, [names[0]]);
  const plan = planPublicRuntimeArchives(lock);
  let requests = 0;
  await assert.rejects(cachePublicRuntimeArchives(plan, dir, { fetch: async () => { requests++; return new Response('tampered'); } }), /checksum mismatch/);
  assert.equal(requests, 1);
  const altered = [{ ...plan[0], integrity: `sha512-${Buffer.alloc(64).toString('base64')}` }];
  await assert.rejects(cachePublicRuntimeArchives(altered, dir, { fetch: async () => { requests++; return new Response(bytes); } }), /checksum mismatch/);
  assert.equal(requests, 2);
  assert.deepEqual(await readdir(dir), []);
});

test('404 is actionable and leaves no archive or partial file', async t => {
  const dir = await directory(t), { lock } = fixture(undefined, [names[0]]);
  let requests = 0;
  await assert.rejects(cachePublicRuntimeArchives(planPublicRuntimeArchives(lock), dir, {
    fetch: async () => { requests++; return new Response('Not Found', { status: 404 }); },
  }), error => /Publish the exact locked public release asset/.test(error.message) && /HTTP 404/.test(error.message));
  assert.equal(requests, 1);
  assert.deepEqual(await readdir(dir), []);
});

test('other HTTP failures do not request the API or claim the asset needs publication', async t => {
  for (const status of [400, 401, 403, 408, 429, 501]) {
    const dir = await directory(t), { lock } = fixture(undefined, [names[0]]);
    let requests = 0, cancelled = false;
    await assert.rejects(cachePublicRuntimeArchives(planPublicRuntimeArchives(lock), dir, { fetch: async () => {
      requests++;
      return new Response(new ReadableStream({ cancel() { cancelled = true; } }), { status });
    } }), error => error.message.includes(`HTTP ${status}`) && !/Publish the exact/.test(error.message));
    assert.equal(requests, 1);
    assert.equal(cancelled, true);
    assert.deepEqual(await readdir(dir), []);
  }
});

test('failed and oversized streams never become trusted cache entries', async t => {
  const dir = await directory(t), { lock, bytes } = fixture(undefined, [names[0]]);
  const plan = planPublicRuntimeArchives(lock);
  for (const headers of [{}, { 'content-length': '999' }]) {
    await assert.rejects(cachePublicRuntimeArchives(plan, dir, {
      maxBytes: 2, fetch: async () => new Response(bytes, { headers }),
    }), /exceeds/);
  }
  await assert.rejects(cachePublicRuntimeArchives(plan, dir, {
    fetch: async () => new Response(new ReadableStream({ start(controller) { controller.error(new Error('interrupted')); } })),
  }), /interrupted/);
  assert.deepEqual(await readdir(dir), []);
});

test('download receives an abort signal with a deadline', async t => {
  const dir = await directory(t), { lock } = fixture(undefined, [names[0]]);
  const keepAlive = setInterval(() => {}, 100);
  try {
    await assert.rejects(cachePublicRuntimeArchives(planPublicRuntimeArchives(lock), dir, {
      timeoutMs: 10,
      fetch: async (_url, { signal }) => new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })),
    }), /timeout|timed out|aborted/i);
  } finally { clearInterval(keepAlive); }
});

test('concurrent cache fills are atomic and leave no partial files', async t => {
  const dir = await directory(t), { lock, bytes, sha256 } = fixture(undefined, [names[0]]);
  const options = { fetch: async () => new Response(bytes) };
  await Promise.all([cachePublicRuntimeArchives(planPublicRuntimeArchives(lock), dir, options),
    cachePublicRuntimeArchives(planPublicRuntimeArchives(lock), dir, options)]);
  assert.deepEqual(await readdir(dir), [`${sha256}.tgz`]);
});

async function installFixture(dir) {
  const dependencies = Object.fromEntries(names.map(name => [name, '1.0.0-worka.1']));
  const rootManifest = { name: 'archive-integration-test', version: '1.0.0', dependencies };
  const lock = { name: rootManifest.name, version: rootManifest.version, lockfileVersion: 3,
    requires: true, packages: { '': rootManifest } };
  const archiveBytes = new Map();
  for (const [index, name] of names.entries()) {
    const source = resolve(dir, `source-${index}`), pkg = resolve(source, 'package');
    await mkdir(pkg, { recursive: true });
    const manifest = { name, version: dependencies[name], main: 'index.js' };
    if (index < 2) {
      manifest.dependencies = { [names[2]]: dependencies[names[2]] };
      manifest.bundleDependencies = [names[2]];
      const nested = resolve(pkg, 'node_modules', names[2]);
      await mkdir(nested, { recursive: true });
      await writeFile(resolve(nested, 'package.json'), JSON.stringify({ name: names[2], version: dependencies[names[2]], main: 'index.js' }));
      await writeFile(resolve(nested, 'index.js'), 'module.exports = "bundled-session-import";');
      lock.packages[`node_modules/${name}/node_modules/${names[2]}`] = { version: dependencies[names[2]], inBundle: true };
    }
    await writeFile(resolve(pkg, 'package.json'), JSON.stringify(manifest));
    await writeFile(resolve(pkg, 'index.js'), `module.exports = ${JSON.stringify(name)};`);
    const tgz = resolve(dir, `archive-${index}.tgz`);
    execFileSync('tar', ['-czf', tgz, '-C', source, 'package']);
    const bytes = await readFile(tgz);
    const { lock: one, sha256 } = fixture(bytes, [name]);
    lock.packages[`node_modules/${name}`] = { ...one.packages[`node_modules/${name}`],
      ...(manifest.dependencies ? { dependencies: manifest.dependencies, bundleDependencies: manifest.bundleDependencies } : {}) };
    archiveBytes.set(sha256, bytes);
  }
  return { rootManifest, lock, archiveBytes };
}

test('staged archives support frozen offline npm ci including bundled session-import', async t => {
  const dir = await directory(t);
  const runtime = resolve(dir, 'runtime');
  await mkdir(runtime);
  const { rootManifest, lock, archiveBytes } = await installFixture(dir);
  const dependencies = rootManifest.dependencies;
  const serialized = JSON.stringify(lock, null, 2) + '\n';
  const plan = planPublicRuntimeArchives(lock);
  const cached = await cachePublicRuntimeArchives(plan, resolve(dir, 'cache'), {
    fetch: async url => new Response(archiveBytes.get(url.split('/').at(-1).replace('.tgz', ''))),
  });
  await stagePublicRuntimeArchives(cached, runtime);
  await writeFile(resolve(runtime, 'package.json'), JSON.stringify(rootManifest));
  await writeFile(resolve(runtime, 'package-lock.json'), serialized);
  execFileSync('npm', ['ci', '--offline', '--ignore-scripts', '--strict-peer-deps', '--no-audit', '--no-fund', '--cache', resolve(dir, 'npm-cache')],
    { cwd: runtime, stdio: 'pipe', timeout: 30_000 });
  assert.equal(await readFile(resolve(runtime, 'package-lock.json'), 'utf8'), serialized);
  for (const name of names) {
    const installed = JSON.parse(await readFile(resolve(runtime, 'node_modules', name, 'package.json'), 'utf8'));
    assert.equal(installed.version, dependencies[name]);
  }
  for (const name of names.slice(0, 2)) {
    const nested = JSON.parse(await readFile(resolve(runtime, 'node_modules', name, 'node_modules', names[2], 'package.json'), 'utf8'));
    assert.equal(nested.version, dependencies[names[2]]);
  }
});

test('the public baseline also survives an internal-only extension', () => {
  const { lock } = fixture();
  const dependencies = { ...lock.packages[''].dependencies, '@example/enterprise-backend': 'file:./private.tgz' };
  assert.deepEqual(planPublicRuntimeArchives(lock, { dependencies }), planPublicRuntimeArchives(lock));
});

test('partial replacements keep the other public defaults and exclude replaced subtrees', () => {
  const { lock } = fixture();
  lock.packages[`node_modules/${names[0]}/node_modules/old-private-child`] = { resolved: 'file:/private/old.tgz' };
  const replacements = { [names[0]]: 'file:/private/codex.tgz' };
  const before = JSON.stringify({ lock, replacements });
  const plan = planPublicRuntimeArchives(lock, { replacements });
  assert.deepEqual(plan.map(item => item.name), names.slice(1));
  assert.ok(plan.every(item => item.url.startsWith('https://github.com/kllilizxc/')));
  assert.equal(JSON.stringify({ lock, replacements }), before);
});

test('all explicit replacements require no public network request', async t => {
  const dir = await directory(t), { lock } = fixture();
  const replacements = Object.fromEntries(names.map(name => [name, `file:/private/${name}.tgz`]));
  const plan = planPublicRuntimeArchives(lock, { replacements });
  assert.deepEqual(plan, []);
  assert.deepEqual(await cachePublicRuntimeArchives(plan, dir, {
    fetch: async () => { throw new Error('private sources must never be passed to the public downloader'); },
  }), []);
});

test('rejects a typo in replacements rather than hiding a required default', () => {
  assert.throws(() => planPublicRuntimeArchives(fixture().lock, {
    replacements: { 'relay-dsh-plugin-typo': 'file:/private/typo.tgz' },
  }), /Unknown runtime replacement/);
});

test('checks fallback versions against the current runtime manifest during overlay builds', () => {
  const { lock } = fixture();
  const dependencies = { ...lock.packages[''].dependencies, [names[1]]: '2.0.0-worka.1' };
  assert.throws(() => planPublicRuntimeArchives(lock, {
    dependencies, replacements: { [names[0]]: 'file:/private/codex.tgz' },
  }), /exact root pin/);
});

test('rejects a missing locked default unless that package is explicitly replaced', () => {
  const { lock } = fixture();
  delete lock.packages[`node_modules/${names[0]}`];
  assert.throws(() => planPublicRuntimeArchives(lock), /missing from the lock/);
  assert.equal(planPublicRuntimeArchives(lock, { replacements: { [names[0]]: 'file:/private/codex.tgz' } }).length, 2);
});

test('overlay sources are relocatable and never replace explicit private sources', () => {
  const { lock, sha256 } = fixture();
  const replacements = { [names[0]]: 'file:./packages/private-codex.tgz' };
  const plan = planPublicRuntimeArchives(lock, { replacements });
  const sources = { ...publicRuntimePackageSources(plan), ...replacements };
  assert.equal(sources[names[0]], replacements[names[0]]);
  for (const name of names.slice(1)) assert.equal(sources[name], `file:./packages/${sha256}.tgz`);
  assert.deepEqual(publicRuntimePackageSources([]), {});
});

for (const replaceCodex of [false, true]) {
  test(`offline overlay npm install: private extension${replaceCodex ? ' plus one private replacement' : ''}`, async t => {
    const dir = await directory(t), runtime = resolve(dir, 'runtime');
    const { rootManifest, lock, archiveBytes } = await installFixture(dir);
    await mkdir(resolve(runtime, 'packages'), { recursive: true });
    const extension = '@example/enterprise-backend';
    const privateManifests = [{ name: extension, version: '1.0.0' }];
    if (replaceCodex) privateManifests.push({ name: names[0], version: '1.0.0-private.1' });
    const privateSources = {};
    for (const [index, manifest] of privateManifests.entries()) {
      const source = resolve(dir, `private-${index}`);
      await mkdir(resolve(source, 'package'), { recursive: true });
      await writeFile(resolve(source, 'package/package.json'), JSON.stringify(manifest));
      const relative = `packages/private-${index}.tgz`;
      execFileSync('tar', ['-czf', resolve(runtime, relative), '-C', source, 'package']);
      privateSources[manifest.name] = `file:./${relative}`;
    }
    const replacements = replaceCodex ? { [names[0]]: privateSources[names[0]] } : {};
    const plan = planPublicRuntimeArchives(lock, { replacements, dependencies: rootManifest.dependencies });
    const requested = [];
    const cached = await cachePublicRuntimeArchives(plan, resolve(dir, 'cache'), {
      fetch: async (url, init) => {
        assert.equal(init.credentials, 'omit');
        assert.equal(init.headers, undefined);
        assert.ok(!url.includes('enterprise') && !url.includes('private'));
        requested.push(url);
        return new Response(archiveBytes.get(url.split('/').at(-1).replace('.tgz', '')));
      },
    });
    assert.equal(requested.length, replaceCodex ? 2 : 3);
    await stagePublicRuntimeArchives(cached, runtime);
    const manifest = { ...rootManifest,
      dependencies: { ...rootManifest.dependencies, ...publicRuntimePackageSources(cached), ...privateSources } };
    await writeFile(resolve(runtime, 'package.json'), JSON.stringify(manifest));
    // An unreachable registry and fresh npm cache prove the remaining public
    // compatibility versions are resolved from staged archives, not the registry.
    execFileSync('npm', ['install', '--offline', '--ignore-scripts', '--strict-peer-deps', '--no-audit', '--no-fund',
      '--registry=https://registry.invalid', '--cache', resolve(dir, 'npm-cache')],
    { cwd: runtime, stdio: 'pipe', timeout: 30_000 });
    const installedLock = JSON.parse(await readFile(resolve(runtime, 'package-lock.json'), 'utf8'));
    for (const name of [...names, extension]) {
      const installed = JSON.parse(await readFile(resolve(runtime, 'node_modules', name, 'package.json'), 'utf8'));
      const expected = name === extension ? '1.0.0'
        : name === names[0] && replaceCodex ? '1.0.0-private.1' : rootManifest.dependencies[name];
      assert.equal(installed.version, expected);
      assert.match(installedLock.packages[`node_modules/${name}`].resolved, /^file:packages\//);
    }
    for (const name of replaceCodex ? [names[1]] : names.slice(0, 2)) {
      const nested = JSON.parse(await readFile(resolve(runtime, 'node_modules', name, 'node_modules', names[2], 'package.json'), 'utf8'));
      assert.equal(nested.version, rootManifest.dependencies[names[2]]);
    }
  });
}

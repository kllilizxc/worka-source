import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { cp, mkdtemp, mkdir, readFile, writeFile, rm, realpath, lstat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

async function file(path, content) { await mkdir(dirname(path), { recursive: true }); await writeFile(path, content); }

test('afterPack uses optimized copied bytes while retaining the existing source and final resource audits', async () => {
  const root = await realpath(await mkdtemp(resolve(tmpdir(), 'worka-hook-')));
  try {
    const projectDir = resolve(root, 'apps/desktop'), runtime = resolve(projectDir, '.runtime');
    const appOutDir = resolve(root, 'output/mac-arm64'), resources = resolve(appOutDir, 'Worka.app/Contents/Resources');
    const trace = resolve(root, 'audits.jsonl');
    const scripts = fileURLToPath(new URL('../scripts/', import.meta.url));
    await mkdir(resolve(projectDir, 'scripts'), { recursive: true });
    for (const name of ['after-pack.cjs', 'runtime-payload.mjs', 'canonical-worka.mjs', 'optional-tunnel.mjs', 'startup-work.mjs', 'cache-native-builtins.mjs', 'optimize-resolution.mjs']) await cp(resolve(scripts, name), resolve(projectDir, 'scripts', name));
    await file(resolve(projectDir, 'node_modules/js-yaml/index.js'), 'exports.dump = value => JSON.stringify(value);');
    await file(resolve(root, 'providers/wechat/runtime/verify-release.mjs'), 'export async function verifyBundledRuntime() { return { release: { sha256: "pinned" } }; }');
    await file(resolve(root, 'scripts/release-audit.mjs'), `import { appendFile } from 'node:fs/promises'; export async function auditReleasePayload(path, options) { if (options.trustedWechatRuntimeSha256 !== 'pinned') throw Error('lost pinned runtime audit'); await appendFile(${JSON.stringify(trace)}, JSON.stringify({path, options}) + '\\n'); return { ok: true }; }`);
    await file(resolve(runtime, 'worka/package.json'), JSON.stringify({ name: '@realiz3r/worka', version: '1.0.0' }));
    const bytes = Buffer.from('locked build input');
    await file(resolve(runtime, 'packages/plugin.tgz'), bytes);
    await file(resolve(runtime, 'package-lock.json'), JSON.stringify({ packages: { 'node_modules/plugin': { version: '1.0.0', resolved: 'file:./packages/plugin.tgz', integrity: 'sha512-' + createHash('sha512').update(bytes).digest('base64') } } }));
    await file(resolve(runtime, 'node_modules/plugin/package.json'), JSON.stringify({ name: 'plugin', version: '1.0.0' }));
    await file(resolve(runtime, 'node_modules/plugin/LICENSE'), 'required');
    await file(resolve(runtime, 'agent-plugins/offline.tgz'), 'must remain');
    await file(resolve(resources, 'default_app.asar'), 'demo');
    await file(resolve(resources, 'app.asar'), 'desktop');
    const hook = createRequire(import.meta.url)(resolve(projectDir, 'scripts/after-pack.cjs'));
    await hook({ appOutDir, packager: { projectDir, appInfo: { updaterCacheDirName: 'worka' } }, electronPlatformName: 'darwin' });
    await assert.rejects(lstat(resolve(resources, 'runtime/packages/plugin.tgz')), { code: 'ENOENT' });
    await assert.rejects(lstat(resolve(resources, 'default_app.asar')), { code: 'ENOENT' });
    assert.equal(await readFile(resolve(resources, 'runtime/agent-plugins/offline.tgz'), 'utf8'), 'must remain');
    assert.equal(await readFile(resolve(runtime, 'packages/plugin.tgz'), 'utf8'), 'locked build input');
    assert.equal(await readFile(resolve(resources, 'app.asar'), 'utf8'), 'desktop');
    await assert.rejects(lstat(resolve(resources, 'runtime/worka')), { code: 'ENOENT' });
    assert.equal((await lstat(resolve(resources, 'runtime/node_modules/@realiz3r/worka'))).isSymbolicLink(), false);
    const audits = (await readFile(trace, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(audits.map(item => item.path), [runtime, resources]);
    assert.ok(audits.every(item => item.options.allowDependencies));
  } finally { await rm(root, { recursive: true, force: true }); }
});

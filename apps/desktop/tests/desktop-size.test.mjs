import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { assertDesktopSizeBudget, compareDesktopSize, DESKTOP_SIZE_BUDGET, reportDesktopSize, writeDesktopSizeReport } from '../scripts/desktop-size.mjs';

const roots = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
async function file(path, bytes) { await mkdir(dirname(path), { recursive: true }); await writeFile(path, bytes); return path; }
async function fixture(platform = 'darwin') {
  const root = await realpath(await mkdtemp(resolve(tmpdir(), 'worka-size-'))); roots.push(root);
  const outputDirectory = resolve(root, 'output');
  const appPath = resolve(outputDirectory, platform === 'darwin' ? 'mac-arm64/Worka.app' : 'win-unpacked');
  const runtime = resolve(appPath, platform === 'darwin' ? 'Contents/Resources/runtime' : 'resources/runtime');
  await file(resolve(runtime, 'release.json'), JSON.stringify({ version: '1.0.0', platform, arch: platform === 'darwin' ? 'arm64' : 'x64', edition: 'external' }));
  await file(resolve(runtime, 'index.js'), 'payload');
  await file(resolve(appPath, 'signature'), 'final signature');
  const artifacts = [await file(resolve(outputDirectory, 'Worka-1.0.0.' + (platform === 'darwin' ? 'dmg' : 'exe')), Buffer.alloc(100)),
    await file(resolve(outputDirectory, 'Worka-1.0.0.zip'), Buffer.alloc(120)),
    await file(resolve(outputDirectory, 'Worka-1.0.0.zip.blockmap'), Buffer.alloc(13))];
  return { root, appPath, runtime, outputDirectory, artifacts };
}

test('measures final signed trees and alternative downloads separately without touching the app', async () => {
  const f = await fixture();
  const result = await writeDesktopSizeReport(f);
  assert.equal(result.report.downloads.length, 2);
  assert.deepEqual(result.report.downloads.map(item => item.bytes), [100, 120]);
  assert.equal(result.report.app.fileBytes, result.report.runtime.fileBytes + 15);
  assert.match(result.path, /desktop-size-darwin-arm64-external\.json$/);
  assert.equal(await readFile(resolve(f.appPath, 'signature'), 'utf8'), 'final signature');
  assert.equal(JSON.parse(await readFile(result.path, 'utf8')).format, 1);
  assert.equal(result.report.comparison, undefined);
});

test('measures the Windows runtime and NSIS rather than misclassifying it as a Mac bundle', async () => {
  const result = await writeDesktopSizeReport(await fixture('win32'));
  assert.equal(result.report.platform, 'win32');
  assert.deepEqual(result.report.downloads.map(item => item.kind), ['nsis', 'zip']);
});

test('compares matching formats and identities; a larger artifact is a negative saving', () => {
  const base = { format: 1, version: '1.0.0', platform: 'darwin', arch: 'arm64', edition: 'external', app: { fileBytes: 200, files: 20 }, runtime: { fileBytes: 100, files: 10 }, downloads: [{ kind: 'dmg', bytes: 80 }, { kind: 'zip', bytes: 100 }] };
  const now = { ...base, version: '1.1.0', app: { fileBytes: 150, files: 12 }, runtime: { fileBytes: 50, files: 5 }, downloads: [{ kind: 'zip', bytes: 120 }] };
  const comparison = compareDesktopSize(base, now);
  assert.equal(comparison.appFileBytes.savedBytes, 50);
  assert.equal(comparison.appFiles.savedBytes, 8);
  assert.equal(comparison.runtimeFiles.savedBytes, 5);
  assert.deepEqual(comparison.downloads, [{ kind: 'zip', before: 100, after: 120, savedBytes: -20, savedFraction: -0.2 }]);
  for (const key of ['platform', 'arch', 'edition']) assert.throws(() => compareDesktopSize({ ...base, [key]: 'different' }, now), /baseline differs/);
  assert.throws(() => compareDesktopSize({ ...base, app: { fileBytes: NaN } }, now), /Invalid byte/);
  assert.throws(() => compareDesktopSize({ ...base, downloads: [{ kind: 'zip', bytes: 1 }, { kind: 'zip', bytes: 2 }] }, now), /Ambiguous/);
});

test('an explicitly supplied baseline must exist and match; it is not silently ignored', async () => {
  const f = await fixture();
  const { path } = await writeDesktopSizeReport(f);
  const baselinePath = await file(resolve(f.root, 'baseline.json'), await readFile(path));
  const { report } = await writeDesktopSizeReport({ ...f, baselinePath });
  assert.equal(report.comparison.appFileBytes.savedBytes, 0);
  await assert.rejects(writeDesktopSizeReport({ ...f, baselinePath: resolve(f.root, 'missing') }), { code: 'ENOENT' });
});

test('does not embed reports into signed resources or accept unrelated output artifacts', async () => {
  const f = await fixture();
  await assert.rejects(writeDesktopSizeReport({ ...f, outputDirectory: f.runtime }), /outside the signed/);
  const outside = await file(resolve(f.root, 'wrong.zip'), 'not a build artifact');
  await assert.rejects(writeDesktopSizeReport({ ...f, artifacts: [outside] }), /output directory/);
  await assert.rejects(writeDesktopSizeReport({ ...f, artifacts: [] }), /No final/);
  const duplicate = await file(resolve(f.outputDirectory, 'old.zip'), 'stale');
  await assert.rejects(writeDesktopSizeReport({ ...f, artifacts: [...f.artifacts, duplicate] }), /More than one zip/);
});

test('packaging report wrapper warns instead of failing a completed build on baseline or artifact mismatches', async () => {
  const f = await fixture();
  const warnings = [], logs = [];
  const io = { warn: (...args) => warnings.push(args.join(' ')), log: (...args) => logs.push(args.join(' ')) };
  const wrongBaseline = await file(resolve(f.root, 'wrong-edition.json'), JSON.stringify({
    format: 1, version: '0.9.0', platform: 'darwin', arch: 'arm64', edition: 'internal',
    app: { fileBytes: 200 }, runtime: { fileBytes: 100 }, downloads: [{ kind: 'dmg', bytes: 80 }],
  }));
  const fallback = await reportDesktopSize({ ...f, baselinePath: wrongBaseline }, io);
  assert.ok(fallback);
  assert.equal(fallback.report.comparison, undefined);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /baseline differs in edition/);
  assert.equal(logs.length, 1);

  const duplicate = await file(resolve(f.outputDirectory, 'extra.dmg'), 'unexpected second dmg');
  const skipped = await reportDesktopSize({ ...f, artifacts: [...f.artifacts, duplicate] }, io);
  assert.equal(skipped, undefined);
  assert.equal(warnings.length, 2);
  assert.match(warnings[1], /More than one dmg/);
});

test('enforces release size budget on app bytes, runtime bytes, file count and typical update download', async () => {
  const f = await fixture();
  await file(resolve(f.runtime, 'node_modules/@realiz3r/worka/package.json'), '{"name":"@realiz3r/worka"}');
  await file(resolve(f.runtime, 'node_modules/@realiz3r/worka/dist/index.js'), 'export const ok = true;');
  const { report } = await writeDesktopSizeReport(f);
  assert.ok(report.typicalUpdate.fileBytes > 0);
  assert.equal(report.typicalUpdate.files, 3);
  assert.equal(assertDesktopSizeBudget(report), true);
  assert.throws(() => assertDesktopSizeBudget(report, { ...DESKTOP_SIZE_BUDGET, maxAppFileBytes: 10 }), /app\.fileBytes/);
  assert.throws(() => assertDesktopSizeBudget(report, { ...DESKTOP_SIZE_BUDGET, maxRuntimeFileBytes: 10 }), /runtime\.fileBytes/);
  assert.throws(() => assertDesktopSizeBudget(report, { ...DESKTOP_SIZE_BUDGET, maxAppFiles: 2 }), /app\.files/);
  assert.throws(() => assertDesktopSizeBudget(report, { ...DESKTOP_SIZE_BUDGET, maxTypicalUpdateBytes: 10 }), /typicalUpdate\.fileBytes/);
});

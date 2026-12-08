import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { stageReleasePayload } from './release-payload.mjs';
import { auditReleasePayload } from './release-audit.mjs';
import { verifyBundledRuntime } from '../providers/wechat/runtime/verify-release.mjs';
const root = resolve(import.meta.dir, '..');
const destination = resolve(root, 'artifacts');
const run = promisify(execFile);
const built = Bun.spawn([process.execPath, 'run', 'build'], { cwd: root, env: { ...process.env, WORKA_CLEAN_BUILD: '1' }, stdout: 'inherit', stderr: 'inherit' });
if (await built.exited) throw new Error('Release build failed');
const stage = await mkdtemp(resolve(tmpdir(), 'worka-pack-'));
try {
  await stageReleasePayload(root, stage);
  await mkdir(destination, { recursive: true });
  const { stdout } = await run('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', destination], {
    cwd: stage, env: { ...process.env, npm_config_cache: resolve(root, '.tmp/npm-cache') },
  });
  const [packed] = JSON.parse(stdout);
  const archive = resolve(destination, packed.filename);
  const sourceManifest = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'));
  const wechatRuntime = sourceManifest.name === '@realiz3r/worka'
    ? await verifyBundledRuntime(resolve(root, 'dist/providers/wechat/runtime')) : undefined;
  try { await auditReleasePayload(archive, { workaRoot: true, trustedWechatRuntimeSha256: wechatRuntime?.release.sha256 }); }
  catch (error) { await rm(archive, { force: true }); throw error; }
  console.log(`PACKED_AND_AUDITED ${archive}`);
} finally { await rm(stage, { recursive: true, force: true }); }

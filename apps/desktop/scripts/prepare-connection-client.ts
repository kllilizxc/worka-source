import { desktopTarget, connectionBinary, goTarget, type DesktopTarget } from './desktop-target.ts';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { chmod, cp, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepareGoToolchain } from './go-toolchain.mjs';

const desktop = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const clientSource = resolve(desktop, 'connection-client');
export const clientBinary = 'bin/worka-tunnel';
export const clientReceipt = 'connection-client.json';
const sourceRecord = 'connection-client/source-lock.json';
const clientResources = 'connection-client';
const carrierRecord = 'connection-client/carrier-provenance.json';
const carrierFiles = ["build-client.py", "carrier-overlay/client-relay.fragment", "carrier-overlay/relay_framed.go", "carrier-overlay/relay_framed_test.go", "carrier-overlay/relay_server_test.go", "carrier-overlay/server-relay.fragment", "carrier-overlay/upstream.json", "carrier_overlay.py"];
const carrierOverlayFiles = carrierFiles.filter(name => name.startsWith('carrier-overlay/')).map(name => name.slice('carrier-overlay/'.length));
const defaultTarget = { platform: 'darwin', arch: 'arm64' } as const;
const forkRevision = '7d13cc77ae8a489cae5f1d86d86091d27764fee2';
const forkVersion = 'v0.0.0-20260908100717-7d13cc77ae8a';
const forkSum = 'h1:8+FB1YHVHUljbJV95NDZWrPds/tEylxTg2o3c/sn74g=';
const productionFiles = ['main.go', 'peer.go', 'production.go'];
/** The pinned client sources: the production files and their tests. */
export const clientGoFiles = ['main.go', 'main_test.go', 'peer.go', 'peer_test.go', 'production.go', 'production_test.go'];
const importedFiles = ['LICENSE', ...clientGoFiles.map(name => 'cmd/worka-tunnel/' + name), 'go.mod', 'go.sum', ...carrierFiles].sort();
const buildArgs = ['build', '-mod=readonly', '-trimpath', '-buildvcs=false', '-tags=', '-ldflags=-buildid='];
type SourceLock = {
  schemaVersion: number; name: string; module: string; go: string;
  upstream: { repository: string; revision: string; module: string; replacement: string; version: string; sum: string; license: string };
  carrier: { protocol: string; replacement: string };
  productionGoFiles: string[];
  files: Record<string, { gitBlob: string; sha256: string; bytes: number }>;
};
type License = { path: string; module: string; sha256: string };
type Receipt = {
  schemaVersion: number; name: string; binary: string; sha256: string; bytes: number;
  platform: string; arch: string; sourceLockSha256: string; carrierSourceSha256: string;
  build: { goVersion: string; goFiles: string[]; tags: string[]; flags: string[]; cgoEnabled: string; buildInfo: string };
  licenses: License[];
};
export const sha256 = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');
const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

async function regularFile(path: string) {
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink()) throw new Error(`Expected regular file: ${path}`);
  return info;
}

/** Verify exact imported bytes before invoking any compiler or dependency download. */
export async function verifyClientSource(source = clientSource): Promise<SourceLock> {
  const lock = JSON.parse(await readFile(resolve(source, 'source-lock.json'), 'utf8')) as SourceLock;
  if (lock.schemaVersion !== 1 || lock.name !== 'worka-tunnel' || lock.module !== 'worka.local/connection' || lock.go !== '1.26.0'
    || lock.upstream?.repository !== 'https://github.com/tiann/tunwg' || lock.upstream.revision !== forkRevision
    || lock.upstream.module !== 'github.com/ntnj/tunwg' || lock.upstream.replacement !== 'github.com/tiann/tunwg'
    || lock.carrier?.protocol !== 'length-v1' || lock.carrier?.replacement !== './.worka-carrier-upstream'
    || lock.upstream.version !== forkVersion || lock.upstream.sum !== forkSum || lock.upstream.license !== 'MIT'
    || !equal(lock.productionGoFiles, productionFiles) || !equal(Object.keys(lock.files).sort(), importedFiles)) {
    throw new Error('Invalid connection client provenance or production source set');
  }
  for (const [name, expected] of Object.entries(lock.files)) {
    await regularFile(resolve(source, name));
    const bytes = await readFile(resolve(source, name));
    const blob = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
    if (bytes.length !== expected.bytes || sha256(bytes) !== expected.sha256 || blob !== expected.gitBlob) {
      throw new Error(`Connection client source integrity mismatch: ${name}`);
    }
  }
  const files = (await readdir(resolve(source, 'cmd/worka-tunnel'))).sort();
  if (!equal(files, clientGoFiles)) {
    throw new Error('Only the pinned production tunnel client and its tests may be compiled');
  }
  return lock;
}

export function productionEnvironment(input: NodeJS.ProcessEnv, target: DesktopTarget = defaultTarget): NodeJS.ProcessEnv {
  if (input.TUNWG_TEST_LOCALHOST) throw new Error('TUNWG_TEST_LOCALHOST is forbidden for production preparation');
  if (input.GOFLAGS?.trim() || input.GOEXPERIMENT?.trim()) throw new Error('Unset GOFLAGS and GOEXPERIMENT for production preparation');
  return { ...input, ...goTarget(target), CGO_ENABLED: '0',
    GOARM64: target.arch === 'arm64' ? 'v8.0' : '', GOAMD64: target.arch === 'x64' ? 'v1' : '', GOFLAGS: '', GOEXPERIMENT: '', GOWORK: 'off', GOENV: 'off', GOTOOLCHAIN: 'local', GOTELEMETRY: 'off' };
}

/** A Linux executable, script, Intel or universal binary is not this desktop target. */
export function verifyMachO(bytes: Buffer) {
  if (bytes.length < 32 || bytes.readUInt32LE(0) !== 0xfeedfacf
    || bytes.readUInt32LE(4) !== 0x0100000c || bytes.readUInt32LE(12) !== 2) {
    throw new Error('Connection client must be a darwin/arm64 Mach-O executable');
  }
}

/** Validate the PE32+ AMD64 header without executing a cross-built client. */
export function verifyPE(bytes: Buffer) {
  if (bytes.length < 64 || bytes.toString('ascii', 0, 2) !== 'MZ') throw new Error('Connection client must be a win32/x64 PE executable');
  const offset = bytes.readUInt32LE(60);
  if (offset < 64 || offset + 26 > bytes.length || bytes.readUInt32LE(offset) !== 0x00004550
    || bytes.readUInt16LE(offset + 4) !== 0x8664 || !(bytes.readUInt16LE(offset + 22) & 2)
    || bytes.readUInt16LE(offset + 24) !== 0x20b) throw new Error('Connection client must be a win32/x64 PE executable');
}
function verifyExecutable(bytes: Buffer, target: DesktopTarget) {
  if (target.platform === 'win32') verifyPE(bytes); else verifyMachO(bytes);
}

/** Decode the inline Go 1.18+ build-info format; compare actual binary evidence. */
export function readBinaryBuildInfo(bytes: Buffer) {
  const magic = Buffer.from('\xff Go buildinf:', 'latin1');
  const offset = bytes.indexOf(magic);
  if (offset < 0 || offset % 16 !== 0 || offset + 32 > bytes.length || bytes[offset + 14] !== 8 || bytes[offset + 15] !== 2) {
    throw new Error('Missing supported Go build information in connection client');
  }
  let cursor = offset + 32;
  const readString = () => {
    let length = 0, shift = 0;
    for (;;) {
      if (cursor >= bytes.length || shift > 28) throw new Error('Invalid Go build information length');
      const value = bytes[cursor++];
      length += (value & 0x7f) * 2 ** shift;
      if (!(value & 0x80)) break;
      shift += 7;
    }
    if (cursor + length > bytes.length) throw new Error('Truncated Go build information');
    const value = bytes.subarray(cursor, cursor + length);
    cursor += length;
    return value;
  };
  const version = readString().toString('utf8'), framed = readString();
  if (framed.length < 33 || framed[framed.length - 17] !== 10) throw new Error('Missing Go module information');
  return `${version}\n${framed.subarray(16, -16).toString('utf8')}`;
}

const normalizedInfo = (info: string) => info.split('\n').map(line => line.trim()).filter(Boolean).join('\n');

export function verifyBuildInfo(info: string, goVersion: string, target: DesktopTarget = defaultTarget) {
  const lines = info.split('\n').map(line => line.trim());
  if (!/^go1\.(?:2[6-9]|[3-9]\d)\.\d+(?:[.-].*)?$/.test(goVersion) || lines[0] !== goVersion
    || !lines.includes('path\tworka.local/connection/cmd/worka-tunnel')
    || !lines.includes('=>\t./.worka-carrier-upstream\t(devel)')) {
    throw new Error('Connection client build metadata does not match its pinned Go source');
  }
  const go = goTarget(target);
  for (const setting of [`GOOS=${go.GOOS}`, `GOARCH=${go.GOARCH}`, target.arch === 'arm64' ? 'GOARM64=v8.0' : 'GOAMD64=v1', 'CGO_ENABLED=0', '-trimpath=true']) {
    if (!lines.includes(`build\t${setting}`)) throw new Error(`Missing connection client build setting: ${setting}`);
  }
  if (/worka_local_test/.test(info) || lines.some(line => /^build\t-tags=.+/.test(line))) {
    throw new Error('Test-tag connection client is forbidden');
  }
}


export function carrierSourceSha256(lock: SourceLock) {
  return sha256(JSON.stringify(carrierFiles.map(name => [name, lock.files[name]!.sha256])));
}
async function auditCarrierProvenance(runtime: string, lock: SourceLock, binarySha256: string, target: DesktopTarget) {
  await regularFile(resolve(runtime, carrierRecord));
  const provenance = JSON.parse(await readFile(resolve(runtime, carrierRecord), 'utf8'));
  const expected = Object.fromEntries(carrierOverlayFiles.map(name => [name, lock.files['carrier-overlay/' + name]!.sha256]));
  const expectedClient = Object.fromEntries(clientGoFiles.map(name => [name, lock.files['cmd/worka-tunnel/' + name]!.sha256]));
  if (provenance.format !== 'worka-client-build-v1' || provenance.production !== true
    || provenance.binarySha256 !== binarySha256 || provenance.target?.GOOS !== goTarget(target).GOOS || provenance.target?.GOARCH !== goTarget(target).GOARCH
    || provenance.goModSha256 !== lock.files['go.mod']!.sha256 || provenance.goSumSha256 !== lock.files['go.sum']!.sha256
    || provenance.carrier?.format !== 'worka-framed-carrier-v1'
    || !equal(provenance.carrier?.overlaySha256, expected) || !equal(provenance.clientSourceSha256, expectedClient)
    || !provenance.carrier?.features?.includes('framed-https-v1')) {
    throw new Error('Connection carrier provenance integrity mismatch');
  }
}

/** Read-only audit, usable without Go or a Mac. It never executes the binary. */
export async function auditConnectionClient(runtime: string, source = clientSource, expectedTarget?: DesktopTarget, options: { optionalBinary?: boolean } = {}): Promise<Receipt> {
  const lock = await verifyClientSource(source);
  const sourceBytes = await readFile(resolve(source, 'source-lock.json'));
  await regularFile(resolve(runtime, clientReceipt));
  const receipt = JSON.parse(await readFile(resolve(runtime, clientReceipt), 'utf8')) as Receipt;
  const target = desktopTarget(receipt.platform);
  if (receipt.arch !== target.arch || expectedTarget && !equal(target, expectedTarget)) throw new Error('Connection client target mismatch');
  const binary = connectionBinary(target);
  if (options.optionalBinary && await lstat(resolve(runtime, binary)).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error; }))
    throw new Error('Optional connection client must not be bundled');
  const bytes = options.optionalBinary ? undefined : await readFile(resolve(runtime, binary));
  if (bytes) {
    const info = await regularFile(resolve(runtime, binary));
    verifyExecutable(bytes, target);
    if (target.platform !== 'win32' && (info.mode & 0o111) === 0) throw new Error('Connection client is not executable');
  }
  if (receipt.schemaVersion !== 1 || receipt.name !== 'worka-tunnel' || receipt.binary !== binary
    || receipt.platform !== target.platform || receipt.arch !== target.arch || !Number.isSafeInteger(receipt.bytes) || receipt.bytes < 1 || !/^[a-f0-9]{64}$/.test(receipt.sha256)
    || bytes && (receipt.bytes !== bytes.length || receipt.sha256 !== sha256(bytes)) || receipt.sourceLockSha256 !== sha256(sourceBytes)
    || receipt.carrierSourceSha256 !== carrierSourceSha256(lock)) {
    throw new Error('Connection client binary/provenance integrity mismatch');
  }
  await auditCarrierProvenance(runtime, lock, receipt.sha256, target);
  await regularFile(resolve(runtime, sourceRecord));
  if (sha256(await readFile(resolve(runtime, sourceRecord))) !== sha256(sourceBytes)) throw new Error('Packaged connection source lock mismatch');
  if (receipt.build?.cgoEnabled !== '0' || !equal(receipt.build.goFiles, productionFiles)
    || !equal(receipt.build.tags, []) || !equal(receipt.build.flags, buildArgs)) throw new Error('Non-production connection client build receipt');
  verifyBuildInfo(receipt.build.buildInfo, receipt.build.goVersion, target);
  const binaryInfo = bytes ? readBinaryBuildInfo(bytes) : receipt.build.buildInfo;
  verifyBuildInfo(binaryInfo, receipt.build.goVersion, target);
  if (normalizedInfo(binaryInfo) !== normalizedInfo(receipt.build.buildInfo)) throw new Error('Connection client embedded build information differs from receipt');
  if (!Array.isArray(receipt.licenses) || !receipt.licenses.some(item => item.module === 'github.com/tiann/tunwg')
    || !receipt.licenses.some(item => item.module === 'Go')) throw new Error('Missing connection client licenses');
  for (const license of receipt.licenses) {
    if (!/^connection-client\/licenses\/[a-zA-Z0-9._-]+$/.test(license.path)) throw new Error('Invalid connection license path');
    await regularFile(resolve(runtime, license.path));
    if (sha256(await readFile(resolve(runtime, license.path))) !== license.sha256) throw new Error(`Connection license integrity mismatch: ${license.path}`);
  }
  const dependencyModules = new Set<string>();
  const lines = binaryInfo.split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].startsWith('dep\t')) dependencyModules.add((lines[i + 1]?.startsWith('=>\t') ? lines[i + 1] : lines[i]).split('\t')[1] === './.worka-carrier-upstream' ? 'github.com/tiann/tunwg' : (lines[i + 1]?.startsWith('=>\t') ? lines[i + 1] : lines[i]).split('\t')[1]!);
  }
  for (const module of dependencyModules) {
    if (!receipt.licenses.some(license => license.module === module)) throw new Error(`Missing connection dependency license: ${module}`);
  }
  const licenseFiles = (await readdir(resolve(runtime, 'connection-client/licenses'))).sort();
  if (!equal(licenseFiles, receipt.licenses.map(license => license.path.split('/').at(-1)).sort())) throw new Error('Unexpected or duplicate connection license resources');
  const upstreamLicense = receipt.licenses.find(item => item.module === 'github.com/tiann/tunwg' && item.path.endsWith('-LICENSE'));
  if (!upstreamLicense || upstreamLicense.sha256 !== sha256(await readFile(resolve(source, 'LICENSE')))) throw new Error('Missing pinned tunwg MIT license');
  // A distribution includes only the client, its receipt, source lock and notices.
  const packaged = (await readdir(resolve(runtime, 'connection-client'))).sort();
  if (!equal(packaged, ['carrier-provenance.json', 'licenses', 'source-lock.json'])) throw new Error('Unexpected connection client resources');
  return receipt;
}

/** Bundle handoffs are explicit local paths, never URLs or automatic downloads. */
export function localBundlePath(value: string): string {
  if (!value.trim() || /^[a-z][a-z0-9+.-]*:/i.test(value) && !(process.platform === 'win32' && /^[a-z]:[\\/]/i.test(value))) throw new Error('Connection client bundle requires a local filesystem path');
  return resolve(value);
}

async function directory(path: string) {
  const info = await lstat(path);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error(`Expected real directory: ${path}`);
}

/** Copy only audited client resources; never copy a runtime, server or credentials. */
export async function installConnectionClientBundle(bundle: string, destination: string, target?: DesktopTarget): Promise<Receipt> {
  const source = localBundlePath(bundle), runtime = localBundlePath(destination);
  const receipt = await auditConnectionClient(source, clientSource, target);
  const binary = receipt.binary;
  await mkdir(runtime, { recursive: true });
  await directory(runtime);
  await mkdir(resolve(runtime, 'bin'), { recursive: true });
  await directory(resolve(runtime, 'bin'));
  // Exclusive staging also keeps concurrent installers from interleaving receipts.
  // An interrupted installation leaves this directory and any backup for inspection.
  const stage = resolve(runtime, '.connection-install');
  try { await mkdir(stage); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error(`Connection client installation is active or interrupted; inspect ${stage} before retrying`);
    throw error;
  }
  let preserveStage = false;
  const previous = resolve(stage, 'previous');
  const moved: string[] = [], installed: string[] = [];
  try {
    await mkdir(resolve(stage, 'bin'));
    await mkdir(resolve(stage, 'connection-client/licenses'), { recursive: true });
    for (const name of [binary, sourceRecord, carrierRecord, ...receipt.licenses.map(item => item.path), clientReceipt]) {
      await cp(resolve(source, name), resolve(stage, name));
    }
    // Re-audit the copied bytes before disturbing a previously installed client.
    await auditConnectionClient(stage);
    await mkdir(resolve(previous, 'bin'), { recursive: true });
    try {
      // Hide the old receipt first, and publish the new receipt last.
      for (const name of [clientReceipt, binary, clientResources]) {
        try { await rename(resolve(runtime, name), resolve(previous, name)); moved.push(name); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      }
      for (const name of [clientResources, binary, clientReceipt]) {
        await rename(resolve(stage, name), resolve(runtime, name)); installed.push(name);
      }
      return await auditConnectionClient(runtime);
    } catch (error) {
      const failures: unknown[] = [error];
      for (const name of installed.reverse()) {
        try { await rm(resolve(runtime, name), { recursive: true, force: true }); } catch (failure) { failures.push(failure); }
      }
      for (const name of moved.reverse()) {
        try { await rename(resolve(previous, name), resolve(runtime, name)); } catch (failure) { failures.push(failure); }
      }
      if (failures.length > 1) {
        preserveStage = true;
        throw new AggregateError(failures, `Connection client rollback is incomplete; preserve and inspect ${stage}`);
      }
      throw error;
    }
  } finally {
    if (!preserveStage) await rm(stage, { recursive: true, force: true });
  }
}

type GoPackage = { GoFiles?: string[]; Module?: { Path: string; Dir: string; Replace?: { Path: string; Dir: string } } };
// `go list -json` writes a sequence of JSON objects, not an array.
function jsonObjects(text: string): GoPackage[] {
  const objects: GoPackage[] = [];
  let start = 0, depth = 0, quoted = false, escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) { if (escaped) escaped = false; else if (ch === '\\') escaped = true; else if (ch === '"') quoted = false; continue; }
    if (ch === '"') quoted = true;
    else if (ch === '{') { if (depth++ === 0) start = i; }
    else if (ch === '}' && --depth === 0) objects.push(JSON.parse(text.slice(start, i + 1)) as GoPackage);
  }
  if (depth !== 0 || quoted || objects.length === 0) throw new Error('Invalid go list JSON');
  return objects;
}

export async function prepareConnectionClient(runtime = resolve(desktop, '.runtime'), options: { bundle?: string; target?: DesktopTarget } = {}): Promise<Receipt> {
  const target = options.target ?? desktopTarget();
  const binary = connectionBinary(target);
  if (options.bundle !== undefined) return installConnectionClientBundle(options.bundle, runtime, target);
  const lock = await verifyClientSource();
  const env = productionEnvironment(process.env, target);
  const toolchain = await prepareGoToolchain({ cache: resolve(desktop, '.cache') });
  if (toolchain.root) env.GOROOT = toolchain.root;
  const go = toolchain.binary;
  try {
    const run = (args: string[], overrides: NodeJS.ProcessEnv = {}) => {
      const result = spawnSync(go, args, { cwd: clientSource, env: { ...env, ...overrides }, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
      if (result.error || result.status !== 0) throw new Error(`Connection client requires a real Go 1.26+ toolchain; ${go} ${args[0]} failed: ${result.error?.message || result.stderr || result.stdout}`);
      return result.stdout.trim();
    };
    const goVersion = run(['env', 'GOVERSION']);
    if (!/^go1\.(?:2[6-9]|[3-9]\d)\.\d+(?:[.-].*)?$/.test(goVersion)) throw new Error(`Go 1.26+ is required, got ${goVersion}`);
    const hostOS = run(['env', 'GOHOSTOS']), hostArch = run(['env', 'GOHOSTARCH']);
    const packages = jsonObjects(run(['list', '-mod=readonly', '-tags=', '-deps', '-json', './cmd/worka-tunnel']));
    if (!equal(packages.at(-1)?.GoFiles?.sort(), productionFiles)) throw new Error('Go selected a non-production client source set');
    run(['mod', 'verify']);
    await verifyClientSource();
    await mkdir(runtime, { recursive: true });
    const stage = await mkdtemp(resolve(runtime, '.connection-build-'));
    try {
      await mkdir(resolve(stage, 'bin'));
      await mkdir(resolve(stage, 'connection-client/licenses'), { recursive: true });
      const output = resolve(stage, binary);
      const built = spawnSync(process.env.WORKA_PYTHON_BINARY || (process.platform === 'win32' ? 'python' : 'python3'), [
        resolve(clientSource, 'build-client.py'), '--go', go, '--test', '--output', output, '--ldflags=-buildid=',
      ], { cwd: clientSource, env, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
      if (built.error || built.status !== 0) throw new Error('Framed connection client build failed: ' + [built.error?.message, built.stdout, built.stderr].filter(Boolean).join('\n'));
      await rename(output + '.provenance.json', resolve(stage, carrierRecord));
      await chmod(output, 0o755);
      const bytes = await readFile(output);
      verifyExecutable(bytes, target);
      const rawInfo = run(['version', '-m', output]);
      // Strip only the compiler's first-line local output path from the receipt.
      const buildInfo = rawInfo.replace(/^[^\n]*:\s*(go[^\n]+)\n/, '$1\n');
      verifyBuildInfo(buildInfo, goVersion, target);
      const modules = new Map<string, string>();
      for (const pkg of packages) {
        const mod = pkg.Module?.Replace ?? pkg.Module;
        if (mod && mod.Path !== lock.module) modules.set(mod.Path, mod.Dir);
      }
      modules.set('Go', run(['env', 'GOROOT']));
      const licenses: License[] = [];
      for (const [module, directory] of [...modules].sort(([a], [b]) => a.localeCompare(b))) {
        const names = (await readdir(directory)).filter(name => /^(LICENSE|COPYING|NOTICE)([.-]|$)/i.test(name)).sort();
        if (!names.length) throw new Error(`Missing dependency license: ${module}`);
        for (const name of names) {
          const original = resolve(directory, name);
          await regularFile(original);
          const destination = `connection-client/licenses/${module.replace(/[^a-zA-Z0-9._-]/g, '_')}-${name}`;
          await cp(original, resolve(stage, destination));
          licenses.push({ module, path: destination, sha256: sha256(await readFile(original)) });
        }
      }
      const sourceBytes = await readFile(resolve(clientSource, 'source-lock.json'));
      const receipt: Receipt = { schemaVersion: 1, name: 'worka-tunnel', binary, sha256: sha256(bytes), bytes: bytes.length,
        ...target, sourceLockSha256: sha256(sourceBytes), carrierSourceSha256: carrierSourceSha256(lock), build: { goVersion, goFiles: productionFiles, tags: [], flags: buildArgs, cgoEnabled: '0', buildInfo }, licenses };
      await writeFile(resolve(stage, sourceRecord), sourceBytes);
      await writeFile(resolve(stage, clientReceipt), JSON.stringify(receipt, null, 2) + '\n');
      await auditConnectionClient(stage);
      if (hostOS === goTarget(target).GOOS && hostArch === goTarget(target).GOARCH) {
        const rejection = spawnSync(output, ['--upstream', 'http://127.0.0.1:1', '--surface', 'owner'], {
          env: { ...env, TUNWG_TEST_LOCALHOST: 'true', TUNWG_API: 'relay.invalid', TUNWG_PATH: stage, TUNWG_AUTH: 'synthetic-build-rejection-check' },
          encoding: 'utf8', timeout: 5_000,
        });
        if (rejection.error || rejection.status !== 1 || !rejection.stderr.includes('test TLS is disabled in production builds') || rejection.stdout) {
          throw new Error('Built connection client did not reject test TLS before relay registration');
        }
      }
      await verifyClientSource();
      return await installConnectionClientBundle(stage, runtime, target);
    } finally {
      await rm(stage, { recursive: true, force: true });
    }
  } finally {
    await toolchain.cleanup();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const receipt = await prepareConnectionClient(undefined, { bundle: process.env.WORKA_CONNECTION_CLIENT_BUNDLE });
  console.log('CONNECTION_CLIENT_PREPARED', { platform: receipt.platform, arch: receipt.arch, sha256: receipt.sha256 });
}

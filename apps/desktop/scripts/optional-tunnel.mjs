import { createHash } from 'node:crypto';
import { copyFile, readFile, rm, stat } from 'node:fs/promises';
import { resolve } from 'node:path';

/** Deterministic asset identity bound to the audited runtime receipt. */
export async function tunnelSpec(runtime) {
  const release = JSON.parse(await readFile(resolve(runtime, 'release.json'), 'utf8'));
  const receipt = JSON.parse(await readFile(resolve(runtime, 'connection-client.json'), 'utf8'));
  if (!/^\d+\.\d+\.\d+$/.test(release.version) || !['darwin', 'win32'].includes(release.platform)
    || !['arm64', 'x64'].includes(release.arch) || receipt.platform !== release.platform || receipt.arch !== release.arch
    || !/^[a-f0-9]{64}$/.test(receipt.sha256) || !Number.isSafeInteger(receipt.bytes) || receipt.bytes < 1 || receipt.bytes > 100_000_000
    || release.connectionClient?.sha256 !== receipt.sha256 || release.connectionClient?.binary !== receipt.binary
    || release.connectionClient?.sourceLockSha256 !== receipt.sourceLockSha256) throw new Error('Invalid tunnel receipt');
  const executable = release.platform === 'win32' ? 'worka-tunnel.exe' : 'worka-tunnel';
  if (receipt.binary !== `bin/${executable}`) throw new Error('Invalid tunnel binary path');
  return { id: 'worka-tunnel', name: '远程连接客户端', version: release.version,
    asset: `Worka-Tunnel-${release.version}-${release.platform}-${release.arch}${release.platform === 'win32' ? '.exe' : ''}`,
    executable, sha256: receipt.sha256, bytes: receipt.bytes };
}

async function checkedSource(runtime, spec) {
  const path = resolve(runtime, 'bin', spec.executable), bytes = await readFile(path);
  if (bytes.length !== spec.bytes || createHash('sha256').update(bytes).digest('hex') !== spec.sha256) throw new Error('Tunnel asset does not match its audited receipt');
  return path;
}

/** Move only the copied payload out of the App; the audited preparation input stays intact. */
export async function makeTunnelOptional(runtime) {
  const receipt = resolve(runtime, 'connection-client.json');
  if (!await stat(receipt).then(() => true, e => { if (e.code === 'ENOENT') return false; throw e; })) return undefined;
  const spec = await tunnelSpec(runtime), binary = await checkedSource(runtime, spec);
  const manifestPath = resolve(runtime, 'agents.json'), manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  if (JSON.stringify(manifest.optionalBinaries) !== JSON.stringify([spec])) throw new Error('Optional binary manifest does not match the audited receipt');
  await rm(binary);
  return spec;
}

/** Stage the exact audited binary for publication beside the App update assets. */
export async function stageTunnelAsset(runtime, directory) {
  const spec = await tunnelSpec(runtime), source = await checkedSource(runtime, spec);
  const destination = resolve(directory, spec.asset);
  await copyFile(source, destination);
  return { ...spec, path: destination };
}

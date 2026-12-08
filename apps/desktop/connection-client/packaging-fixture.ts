import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, relative, resolve } from 'node:path';
import { carrierSourceSha256, clientGoFiles, clientSource, sha256 } from '../scripts/prepare-connection-client.ts';
import { connectionBinary, goTarget, type DesktopTarget } from '../scripts/desktop-target.ts';

/** Structural audit fixture only: no runnable machine code, never a build result. */
export async function writePackagingFixture(root: string, target: DesktopTarget = { platform: 'darwin', arch: 'arm64' }) {
  const rel = relative(tmpdir(), root);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) throw new Error('Audit fixtures must remain in a temporary test directory');
  const goVersion = 'go1.26.0';
  const moduleInfo = 'path\tworka.local/connection/cmd/worka-tunnel\n'
    + 'mod\tworka.local/connection\t(devel)\t\n'
    + 'dep\tgithub.com/ntnj/tunwg\tv0.0.0\t\n'
    + '=>\t./.worka-carrier-upstream\t(devel)\t\n'
    + `build\t-trimpath=true\nbuild\tCGO_ENABLED=0\nbuild\tGOARCH=${goTarget(target).GOARCH}\nbuild\tGOOS=${goTarget(target).GOOS}\nbuild\t${target.platform === 'win32' ? 'GOAMD64=v1' : 'GOARM64=v8.0'}\n`;
  const encode = (bytes: Buffer) => {
    let remaining = bytes.length;
    const prefix = [];
    do { const low = remaining & 0x7f; remaining = Math.floor(remaining / 128); prefix.push(low | (remaining ? 0x80 : 0)); } while (remaining);
    return Buffer.concat([Buffer.from(prefix), bytes]);
  };
  // Intentionally invalid as an executable: zero load commands and no program.
  // Unit tests validate audit parsing only; compilation is separately verified.
  const offset = target.platform === 'win32' ? 128 : 32;
  const header = Buffer.alloc(offset + 32);
  if (target.platform === 'win32') {
    header.write('MZ'); header.writeUInt32LE(64, 60); header.writeUInt32LE(0x4550, 64);
    header.writeUInt16LE(0x8664, 68); header.writeUInt16LE(2, 86); header.writeUInt16LE(0x20b, 88);
  } else {
    header.writeUInt32LE(0xfeedfacf, 0); header.writeUInt32LE(0x0100000c, 4); header.writeUInt32LE(2, 12);
  }
  Buffer.from('\xff Go buildinf:', 'latin1').copy(header, offset); header[offset + 14] = 8; header[offset + 15] = 2;
  const bytes = Buffer.concat([header, encode(Buffer.from(goVersion)), encode(Buffer.concat([Buffer.alloc(16), Buffer.from(moduleInfo), Buffer.alloc(16)]))]);
  const lock = await readFile(resolve(clientSource, 'source-lock.json'));
  const license = await readFile(resolve(clientSource, 'LICENSE'));
  const source = JSON.parse(lock.toString('utf8'));
  const goLicense = Buffer.from('Synthetic Go license fixture; never distributed.\n');
  const receipt = { schemaVersion: 1, name: 'worka-tunnel', binary: connectionBinary(target), sha256: sha256(bytes), bytes: bytes.length,
    ...target, sourceLockSha256: sha256(lock), carrierSourceSha256: carrierSourceSha256(source),
    build: { goVersion, goFiles: ['main.go', 'peer.go', 'production.go'], tags: [], cgoEnabled: '0',
      flags: ['build', '-mod=readonly', '-trimpath', '-buildvcs=false', '-tags=', '-ldflags=-buildid='], buildInfo: `${goVersion}\n${moduleInfo}` },
    licenses: [{ module: 'github.com/tiann/tunwg', path: 'connection-client/licenses/github.com_tiann_tunwg-LICENSE', sha256: sha256(license) },
      { module: 'Go', path: 'connection-client/licenses/Go-LICENSE', sha256: sha256(goLicense) }],
  };
  await mkdir(resolve(root, 'bin'), { recursive: true });
  await mkdir(resolve(root, 'connection-client/licenses'), { recursive: true });
  await writeFile(resolve(root, receipt.binary), bytes, { mode: 0o755 });
  await writeFile(resolve(root, 'connection-client/source-lock.json'), lock);
  const provenance = { format: 'worka-client-build-v1', production: true, binarySha256: receipt.sha256,
    target: goTarget(target), goModSha256: source.files['go.mod'].sha256, goSumSha256: source.files['go.sum'].sha256,
    clientSourceSha256: Object.fromEntries(clientGoFiles.map(name=>[name,source.files['cmd/worka-tunnel/'+name].sha256])),
    carrier: { format: 'worka-framed-carrier-v1', features: ['framed-https-v1'],
      overlaySha256: Object.fromEntries(Object.keys(source.files).filter(name=>name.startsWith('carrier-overlay/')).sort().map(name=>[name.slice('carrier-overlay/'.length),source.files[name].sha256])) } };
  await writeFile(resolve(root, 'connection-client/carrier-provenance.json'), JSON.stringify(provenance));

  await writeFile(resolve(root, receipt.licenses[0].path), license);
  await writeFile(resolve(root, receipt.licenses[1].path), goLicense);
  await writeFile(resolve(root, 'connection-client.json'), JSON.stringify(receipt));
  await writeFile(resolve(root, 'release.json'), JSON.stringify({ ...target, version: '0.0.0', connectionClient: {
    binary: receipt.binary, sha256: receipt.sha256, sourceLockSha256: receipt.sourceLockSha256,
  } }));
  return receipt;
}

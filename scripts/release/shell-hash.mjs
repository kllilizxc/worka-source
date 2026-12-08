import { createHash } from 'node:crypto';
import * as nodeFs from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';

// Electron's patched fs presents app.asar as a directory. The signed shell
// hash must read the same actual archive bytes as the release signer.
const fs = process.versions.electron ? createRequire(process.execPath)('original-fs') : nodeFs;
const { closeSync, lstatSync, openSync, readSync, readdirSync, readlinkSync } = fs;

/** Hash the actual signed shell, including signatures and metadata. Runtime bytes
 * are intentionally excluded: differential updates never modify the App bundle. */
export function computeElectronShellSha256Sync(appPath) {
  const root = resolve(appPath);
  const runtimePath = appPath.endsWith('.app') ? 'Contents/Resources/runtime' : 'Resources/runtime';
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(256 * 1024);
  function walk(dir, prefix = '') {
    for (const name of readdirSync(dir).sort()) {
      const rel = prefix ? `${prefix}/${name}` : name;
      if (rel === runtimePath) continue;
      const path = join(dir, name), info = lstatSync(path);
      if (info.isSymbolicLink()) hash.update(`L:${JSON.stringify(rel)}:${JSON.stringify(readlinkSync(path))}\n`);
      else if (info.isDirectory()) { hash.update(`D:${JSON.stringify(rel)}\n`); walk(path, rel); }
      else if (info.isFile()) {
        const fileHash = createHash('sha256'), fd = openSync(path, 'r');
        try { let n; while ((n = readSync(fd, buffer, 0, buffer.length, null)) !== 0) fileHash.update(buffer.subarray(0, n)); }
        finally { closeSync(fd); }
        hash.update(`F:${JSON.stringify(rel)}:${info.mode & 0o111 ? '755' : '644'}:${fileHash.digest('hex')}\n`);
      } else throw new Error(`Unsupported shell entry: ${rel}`);
    }
  }
  walk(root);
  return hash.digest('hex');
}
export async function computeElectronShellSha256(appPath) {
  const root = resolve(appPath);
  const runtimePath = appPath.endsWith('.app') ? 'Contents/Resources/runtime' : 'Resources/runtime';
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(256 * 1024);
  const asyncFs = fs.promises;
  async function walk(dir, prefix = '') {
    for (const name of (await asyncFs.readdir(dir)).sort()) {
      const rel = prefix ? `${prefix}/${name}` : name;
      if (rel === runtimePath) continue;
      const path = join(dir, name), info = await asyncFs.lstat(path);
      if (info.isSymbolicLink()) hash.update(`L:${JSON.stringify(rel)}:${JSON.stringify(await asyncFs.readlink(path))}\n`);
      else if (info.isDirectory()) { hash.update(`D:${JSON.stringify(rel)}\n`); await walk(path, rel); }
      else if (info.isFile()) {
        const fileHash = createHash('sha256'), fd = await asyncFs.open(path, 'r');
        try { let n; while ((n = (await fd.read(buffer, 0, buffer.length, null)).bytesRead) !== 0) fileHash.update(buffer.subarray(0, n)); }
        finally { await fd.close(); }
        hash.update(`F:${JSON.stringify(rel)}:${info.mode & 0o111 ? '755' : '644'}:${fileHash.digest('hex')}\n`);
      } else throw new Error(`Unsupported shell entry: ${rel}`);
    }
  }
  await walk(root);
  return hash.digest('hex');
}

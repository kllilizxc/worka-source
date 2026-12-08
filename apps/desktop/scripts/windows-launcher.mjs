import { execFile } from 'node:child_process';
import { access, copyFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';

const execute = promisify(execFile);
/** Framework's compiler embeds a PE timestamp and random module GUID. Neither
 * is executable behavior; normalize both so unchanged recovery code has stable
 * signed inventory bytes across adjacent app versions. */
export function normalizeLauncherBytes(input) {
  const bytes = Buffer.from(input);
  if (bytes.length < 256 || bytes.toString('ascii', 0, 2) !== 'MZ') throw new Error('Invalid Windows launcher PE');
  const pe = bytes.readUInt32LE(0x3c);
  if (pe + 256 > bytes.length || bytes.toString('ascii', pe, pe + 4) !== 'PE\0\0') throw new Error('Invalid Windows launcher header');
  const sections = bytes.readUInt16LE(pe + 6), optionalSize = bytes.readUInt16LE(pe + 20), optional = pe + 24;
  const pe64 = bytes.readUInt16LE(optional) === 0x20b;
  if (!pe64 && bytes.readUInt16LE(optional) !== 0x10b) throw new Error('Invalid Windows launcher format');
  const table = optional + optionalSize;
  function offset(rva, size = 1) {
    for (let index = 0; index < sections; index++) {
      const entry = table + index * 40;
      if (entry + 40 > bytes.length) throw new Error('Truncated Windows launcher section');
      const address = bytes.readUInt32LE(entry + 12), length = bytes.readUInt32LE(entry + 16), start = bytes.readUInt32LE(entry + 20);
      if (rva >= address && rva + size <= address + length && start + rva - address + size <= bytes.length) return start + rva - address;
    }
    throw new Error('Invalid Windows launcher section offset');
  }
  const directory = optional + (pe64 ? 112 : 96), cli = offset(bytes.readUInt32LE(directory + 14 * 8), 16);
  const metadata = offset(bytes.readUInt32LE(cli + 8), bytes.readUInt32LE(cli + 12));
  if (bytes.toString('ascii', metadata, metadata + 4) !== 'BSJB') throw new Error('Invalid Windows launcher metadata');
  let cursor = metadata + 16 + bytes.readUInt32LE(metadata + 12);
  cursor = (cursor + 3) & ~3;
  const streams = bytes.readUInt16LE(cursor + 2); cursor += 4;
  let guid;
  for (let index = 0; index < streams; index++) {
    const start = bytes.readUInt32LE(cursor), size = bytes.readUInt32LE(cursor + 4), nameStart = cursor + 8;
    const end = bytes.indexOf(0, nameStart);
    if (end < 0 || end - nameStart > 32 || metadata + start + size > bytes.length) throw new Error('Invalid Windows launcher stream');
    if (bytes.toString('ascii', nameStart, end) === '#GUID') {
      if (size !== 16) throw new Error('Windows launcher must contain exactly one module identifier');
      guid = metadata + start;
    }
    cursor = (end + 4) & ~3;
  }
  if (guid === undefined) throw new Error('Windows launcher module identifier is missing');
  bytes.writeUInt32LE(0, pe + 8); // COFF linker timestamp
  bytes.writeUInt32LE(0, optional + 64); // image checksum, before signing
  bytes.fill(0, guid, guid + 16);
  createHash('sha256').update(bytes).digest().copy(bytes, guid, 0, 16);
  return bytes;
}

export async function buildWindowsLauncher({ output, icon, source = resolve(import.meta.dirname, '../src/windows-launcher.cs'), run = execute } = {}) {
  if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('Build the Windows recovery entry on Windows x64');
  if (!output) throw new Error('Windows launcher output is required');
  const systemRoot = process.env.SystemRoot;
  if (!systemRoot) throw new Error('Windows system root is unavailable');
  const compiler = resolve(systemRoot, 'Microsoft.NET/Framework64/v4.0.30319/csc.exe');
  await access(compiler); await mkdir(dirname(output), { recursive: true });
  await run(compiler, ['/noconfig', '/nologo', '/optimize+', '/debug-', '/target:winexe', '/platform:x64',
    '/reference:System.dll', '/reference:System.Core.dll', '/reference:System.Web.Extensions.dll', '/reference:System.Windows.Forms.dll',
    '/win32manifest:' + resolve(import.meta.dirname, '../src/windows-launcher.manifest'),
    ...(icon ? ['/win32icon:' + icon] : []), '/out:' + output, source], { windowsHide: true });
  await writeFile(output, normalizeLauncherBytes(await readFile(output)));
  return output;
}

export async function windowsLauncherIcon(pngPath, output) {
  const { default: sharp } = await import('sharp');
  const png = await sharp(await readFile(pngPath)).resize(256, 256).png().toBuffer();
  const header = Buffer.alloc(22);
  header.writeUInt16LE(1, 2); header.writeUInt16LE(1, 4);
  header.writeUInt16LE(1, 10); header.writeUInt16LE(32, 12);
  header.writeUInt32LE(png.length, 14); header.writeUInt32LE(22, 18);
  await writeFile(output, Buffer.concat([header, png]));
  return output;
}

/** Called before electron-builder signs/archives the Windows payload. Root
 * shortcuts keep their existing Worka.exe path; runtime workers use Electron. */
export async function installWindowsLauncher(appOutDir, projectDir) {
  const launcher = resolve(appOutDir, 'Worka.exe'), runtime = resolve(appOutDir, 'Worka-runtime.exe');
  await rename(launcher, runtime);
  await copyFile(resolve(projectDir, 'dist/Worka.exe'), launcher);
}

import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

/** Use the checksums shipped in the exactly pinned Electron npm package.
 * @param {string} projectDir
 * @param {{ platform?: string, arch?: string }} [target]
 * @returns {Promise<{ force: false, checksums: Record<string, string> }>} */
export async function lockedElectronDownload(projectDir, { platform = process.platform, arch = process.arch } = {}) {
  const manifest = JSON.parse(await readFile(resolve(projectDir, 'package.json'), 'utf8'));
  const version = manifest.devDependencies?.electron;
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(version))
    throw new Error('Desktop requires an exact Electron version pin');
  const installed = JSON.parse(await readFile(resolve(projectDir, 'node_modules/electron/package.json'), 'utf8'));
  if (installed.name !== 'electron' || installed.version !== version)
    throw new Error(`Installed Electron does not match the desktop pin ${version}`);
  const checksums = JSON.parse(await readFile(resolve(projectDir, 'node_modules/electron/checksums.json'), 'utf8'));
  if (!checksums || typeof checksums !== 'object' || Array.isArray(checksums) || !Object.keys(checksums).length
    || Object.entries(checksums).some(([name, hash]) => !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(name)
      || typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)))
    throw new Error('Installed Electron checksums are invalid');
  const file = `electron-v${version}-${platform}-${arch}.zip`;
  if (!Object.hasOwn(checksums, file)) throw new Error(`Installed Electron checksums do not contain ${file}`);
  // builder 26.15.3 preserves this GetOptions discriminator through both
  // conversions; checksums alone (or mirrorOptions) would lose the hash map.
  return { force: false, checksums };
}

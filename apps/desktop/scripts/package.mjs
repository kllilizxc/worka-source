process.noAsar = true;
import { resolve } from 'node:path';
import { readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { basename } from 'node:path';
import { lockedElectronDownload } from './locked-electron-download.mjs';
import { assertDesktopSizeBudget, measureDesktopBudgetTarget, reportDesktopSize } from './desktop-size.mjs';

if (!['win32', 'darwin'].includes(process.platform))
  throw new Error('Package the desktop app on native macOS or Windows; WSL/Linux is not a Windows build host.');

try {
  const { build: electronBuild } = await import('electron-builder');
  const projectDir = resolve(import.meta.dirname, '..');
  const electronDownload = await lockedElectronDownload(projectDir);
  const manifest = JSON.parse(await readFile(resolve(projectDir, 'package.json'), 'utf8'));
  const artifacts = new Set();
  const build = async options => {
    const files = await electronBuild({ ...options, config: { ...options.config, electronDownload } });
    for (const file of files) artifacts.add(resolve(projectDir, file));
    return files;
  };
  let result;
  if (process.platform === 'win32') {
    const { packageWindows } = await import('./package-windows.mjs');
    result = await packageWindows({ build });
  } else {
    const { packageMacos } = await import('./package-macos.mjs');
    result = await packageMacos({ build });
  }
  // Publish the audited first-use client alongside the update artifacts.
  const outputDirectory = resolve(projectDir, manifest.build.directories.output);
  const { stageTunnelAsset } = await import('./optional-tunnel.mjs');
  const tunnel = await stageTunnelAsset(resolve(projectDir, '.runtime'), outputDirectory);
  const inventoryPath = resolve(outputDirectory, process.platform === 'win32' ? 'windows-artifacts.json' : 'app-update-artifacts.json');
  const inventory = await readFile(inventoryPath, 'utf8').then(JSON.parse, error => { if (error.code !== 'ENOENT') throw error; });
  if (inventory) {
    if (process.platform === 'win32') inventory.files.push({ file: basename(tunnel.path), sha256: createHash('sha256').update(await readFile(tunnel.path)).digest('hex') });
    else inventory.files.push(basename(tunnel.path));
    await writeFile(inventoryPath, JSON.stringify(inventory, null, 2) + '\n');
  }
  const { verifyRuntimeStartup } = await import('./verify-runtime-startup.mjs');
  await verifyRuntimeStartup({ appPath: result.appPath, projectDir });
  // Measure final signed/verified bytes, not intermediate builder inputs. Reports
  // stay outside the App and are not added to its publishing/update inventory.
  const measured = await measureDesktopBudgetTarget(result.appPath);
  console.error('DESKTOP_SIZE_MEASURED', JSON.stringify(measured));
  const sizeResult = await reportDesktopSize({
    appPath: result.appPath,
    artifacts: [...artifacts],
    outputDirectory: resolve(projectDir, manifest.build.directories.output),
    baselinePath: process.env.WORKA_SIZE_BASELINE,
  });
  assertDesktopSizeBudget(sizeResult?.report ?? measured);
} catch (error) {
  // Got errors otherwise omit the failed resource. Never log headers, userinfo
  // or query strings, which may contain credentials or signed redirect tokens.
  try {
    const address = error.options?.url ?? error.request?.requestUrl;
    if (address) {
      const url = new URL(address);
      if (['http:', 'https:'].includes(url.protocol))
        console.error(`Desktop download failed: ${url.origin}${url.pathname}`);
    }
  } catch {}
  throw error;
}

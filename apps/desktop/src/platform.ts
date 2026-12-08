import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

export function runtimeExecutable(runtime: string, name: string, platform = process.platform) {
  return resolve(runtime, 'bin', name + (platform === 'win32' ? '.exe' : ''));
}

/** Resolve the single Node.js runtime (Electron under ELECTRON_RUN_AS_NODE=1). */
export function runtimeNodeExecutable(runtime: string, platform = process.platform, execPath = process.execPath): string {
  const legacyFixtureNode = runtimeExecutable(runtime, 'node', platform);
  try {
    if (existsSync(legacyFixtureNode) && statSync(legacyFixtureNode).size > 65536) return legacyFixtureNode;
  } catch {}
  if (process.versions.electron && existsSync(execPath)) return execPath;
  for (const marker of [resolve(runtime, 'bin/.electron-path'), resolve(runtime, '../.electron-path')]) {
    try {
      if (existsSync(marker)) {
        const recorded = readFileSync(marker, 'utf8').trim();
        if (recorded && existsSync(recorded)) return recorded;
      }
    } catch {}
  }
  const packaged = platform === 'win32'
    ? resolve(runtime, '../../Worka-runtime.exe')
    : resolve(runtime, '../../MacOS/Worka');
  if (existsSync(packaged)) return packaged;
  // Pre-transition installations used Electron as the root launch entry.
  if (platform === 'win32' && existsSync(resolve(runtime, '../../Worka.exe'))) return resolve(runtime, '../../Worka.exe');
  const localElectron = platform === 'win32'
    ? resolve(runtime, '../node_modules/electron/dist/electron.exe')
    : resolve(runtime, '../node_modules/electron/dist/Electron.app/Contents/MacOS/Electron');
  if (existsSync(localElectron)) return localElectron;
  try {
    const here = typeof __dirname === 'string' ? __dirname : dirname(fileURLToPath(import.meta.url));
    const checkoutElectron = platform === 'win32'
      ? resolve(here, '../node_modules/electron/dist/electron.exe')
      : resolve(here, '../node_modules/electron/dist/Electron.app/Contents/MacOS/Electron');
    if (existsSync(checkoutElectron)) return checkoutElectron;
  } catch {}
  return execPath;
}

export function runtimeEnvironment(runtime: string, input: NodeJS.ProcessEnv = process.env, platform = process.platform): NodeJS.ProcessEnv {
  const env = { ...input };
  // Windows environment names are case insensitive; duplicate Path/PATH entries
  // can make child_process silently select the unmodified value.
  const paths = Object.keys(env).filter(key => platform === 'win32' ? key.toLowerCase() === 'path' : key === 'PATH');
  const inherited = paths.map(key => env[key]).filter(Boolean).join(platform === 'win32' ? ';' : ':');
  for (const key of paths) delete env[key];
  env.PATH = [resolve(runtime, 'bin'), inherited].filter(Boolean).join(platform === 'win32' ? ';' : ':');
  return env;
}

// Junctions do not require Windows Developer Mode or administrator privileges.
export const directoryLinkType = process.platform === 'win32' ? 'junction' : 'dir';

export async function terminateProcessTree(pid: number, signal: NodeJS.Signals = 'SIGKILL', platform = process.platform,
  execute = promisify(execFile), kill = process.kill) {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('Invalid host process ID');
  if (platform === 'win32') {
    const command = resolve(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe');
    await execute(command, ['/PID', String(pid), '/T', '/F'], { windowsHide: true });
  } else {
    try { kill(-pid, signal); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
  }
}

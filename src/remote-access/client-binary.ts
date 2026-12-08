import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';

export interface ConnectionClientOptions {
  binary?: string;
  desktopRuntime?: string;
  ensureBinary?(signal: AbortSignal): Promise<unknown>;
}

/** Prefer the composition root's exact path (including an on-demand cache).
 * The desktop fallback also serves older callers and must retain Windows' .exe. */
export async function connectionClientState(options: ConnectionClientOptions, platform = process.platform): Promise<{
  binary: string | undefined; clientAvailable: boolean;
}> {
  const binary = options.binary ?? (options.desktopRuntime
    ? resolve(options.desktopRuntime, 'bin', platform === 'win32' ? 'worka-tunnel.exe' : 'worka-tunnel')
    : undefined);
  if (!binary) return { binary, clientAvailable: false };
  if (!isAbsolute(binary)) throw new Error('连接客户端必须使用绝对路径');
  // Download only on connection intent, not while opening local settings.
  if (options.ensureBinary) return { binary, clientAvailable: true };
  try {
    if (!(await stat(binary)).isFile()) return { binary, clientAvailable: false };
    await access(binary, constants.X_OK);
    return { binary, clientAvailable: true };
  } catch (error) {
    if (!['ENOENT', 'ENOTDIR', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    return { binary, clientAvailable: false };
  }
}

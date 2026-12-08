import { stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';

/** Called only after main's local top-level sender check. Paths never come from IPC input. */
export async function revealDesktopSource(input: unknown, localHost: { request(method: string, input: unknown): Promise<unknown> }, stillCurrent: () => boolean, reveal: (path: string) => void) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => key !== 'desktopId') ||
      typeof (input as { desktopId?: unknown }).desktopId !== 'string' || !(input as { desktopId: string }).desktopId.trim()) throw new Error('Invalid desktop source request');
  const desktopId = (input as { desktopId: string }).desktopId;
  const project = await localHost.request('desktop.source', { desktopId }) as { directory?: unknown } | null;
  const directory = project?.directory;
  if (typeof directory !== 'string' || !isAbsolute(directory) || directory.includes('\0') || !(await stat(directory)).isDirectory()) throw new Error('Desktop source folder is unavailable');
  // Navigation or host replacement while reading must not reveal the previous location.
  if (!stillCurrent()) throw new Error('Desktop selection changed');
  reveal(directory);
  return { revealed: true };
}

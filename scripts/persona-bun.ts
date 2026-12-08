import { existsSync } from 'node:fs';
import { delimiter, join, resolve } from 'node:path';
import { spawn, spawnSync, type SpawnOptions } from 'node:child_process';

/** Resolve a compatible builder before creating or stopping any persona host. */
export function resolvePersonaBun(configured = process.env.WORKA_PERSONA_BUN, path = process.env.PATH ?? '', probe = (candidate: string) => {
  const result = spawnSync(candidate, ['--version'], { encoding: 'utf8' });
  return result.status === 0 ? result.stdout.trim() : '';
}): string {
  const candidates = configured ? [resolve(configured)] : path.split(delimiter).filter(Boolean).map(dir => join(dir, process.platform === 'win32' ? 'bun.exe' : 'bun'));
  for (const candidate of [...new Set(candidates)]) {
    if (!existsSync(candidate)) continue;
    const match = /^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(probe(candidate));
    if (!match) continue;
    const [major, minor, patch] = match.slice(1).map(Number);
    if (major! > 1 || (major === 1 && (minor! > 4 || (minor === 4 && patch! >= 4)))) return candidate;
  }
  throw new Error(configured ? `WORKA_PERSONA_BUN (${configured}) must be Bun 1.4.4 or newer` : 'Persona instances require Bun 1.4.4 or newer; install it on PATH or set WORKA_PERSONA_BUN before starting.');
}

/** Launch the development host with the executable that passed the version check. */
export function spawnPersonaHost(bun: string, script: string, args: string[], options: SpawnOptions) {
  return spawn(bun, [script, ...args], options);
}

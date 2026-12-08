import { existsSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';

const checkoutMarkers = ['.git', 'AGENTS.md', 'CLAUDE.md'];

/** Compare physical runtime roots, including platforms where /tmp is a symlink. */
export function samePersonaRuntime(actual: string, expected: string): boolean {
  return realpathSync(actual) === realpathSync(expected);
}

export function assertPersonaInstanceLocation(path: string): string {
  const instance = resolve(path);
  for (let current = instance; ; current = dirname(current)) {
    for (const marker of checkoutMarkers) {
      const found = join(current, marker);
      if (existsSync(found)) throw Error(`Persona instance directory must be outside every Git checkout; found ${found}. Choose a directory under TMPDIR instead.`);
    }
    const parent = dirname(current);
    if (parent === current) return instance;
  }
}

export function defaultPersonaInstanceDir(runId: string, persona: string, base = join(tmpdir(), 'worka-persona')): string {
  if (!/^[a-zA-Z0-9-]+$/.test(runId) || !/^[a-z][a-z0-9-]*$/.test(persona)) throw Error('Invalid persona run or persona name');
  if (!isAbsolute(base)) throw Error('Persona instance root must be absolute');
  return assertPersonaInstanceLocation(join(base, runId, persona));
}

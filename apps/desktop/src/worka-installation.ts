import { resolve } from 'node:path';
import { readFile } from 'node:fs/promises';
import { assertDesktopCompatibility } from '../../../src/updates/desktop-compatibility';
export const WORKA_PACKAGE = '@realiz3r/worka';
export async function validateWorka(directory: string, runtime: string) {
  const manifest = JSON.parse(await readFile(resolve(directory, 'package.json'), 'utf8'));
  await assertDesktopCompatibility(manifest, runtime);
  return manifest;
}

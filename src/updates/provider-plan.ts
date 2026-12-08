import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseNotePublication, type NotePublication } from '../note-publication';
import type { ProviderPlan } from '../provider-dependencies';

/** Provider requirements are read from the exact candidate before acquisition. */
export async function readProviderRequirements(directory: unknown): Promise<NotePublication['providers']> {
  if (typeof directory !== 'string') return undefined;
  try {
    const providers = parseNotePublication(JSON.parse(await readFile(resolve(directory, 'worka-note.json'), 'utf8'))).providers;
    return providers && Object.keys(providers).length ? providers : undefined;
  }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
}

/** Ignore changing display/consumer state, but pin every executable byte and source. */
export function providerPlanIdentity(plan: readonly ProviderPlan[]): string {
  return JSON.stringify(plan.map(({packageName,range,version,source,integrity,requirementSource}) =>
    ({packageName,range,version,source,integrity,requirementSource})).sort((a,b) => a.packageName.localeCompare(b.packageName)));
}

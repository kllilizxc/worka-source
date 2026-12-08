import type { CoreStore } from './core/store';
import { activeExecutableContract } from './note-capabilities';
import { capabilityValidator } from './runtime/capability-validation';

/** Call inside the state record's write queue. Model publication fences that same
 * record, so an old schema cannot validate a write after the new code commits. */
export async function validateNoteStateWrite(core: Pick<CoreStore, 'notesForState' | 'getNote'>, ref: string, value: unknown): Promise<void> {
  if (ref.endsWith(':config')) {
    const owner = await core.getNote(ref.slice(0, -':config'.length));
    const schema = owner && activeExecutableContract(owner.value)?.model?.config?.schema;
    if (schema && !capabilityValidator({ ...schema, required: [] })(value)) throw new Error('Configuration does not match the active note model');
  }
}

import type { CoreStore } from './core/store';
import type { JsonValue, NoteRecord, RecordCommitWrite, RecordSnapshot } from './core/types';
import type { NoteExecutableContract } from '@dsh-workbench/runtime/internal';
import { noteConfigRef } from '@dsh-workbench/runtime/internal';
import { readableExecutableContract } from './note-capabilities';
import { assertPortableNoteConfig } from './portability-check';
import { capabilityValidator } from './runtime/capability-validation';

/** Creation writes only caller-supplied configuration. Model defaults belong to activation. */
export async function initializeNoteConfig(core: Pick<CoreStore, 'readRecord' | 'writeRecord'>, noteId: string, initial?: Record<string, JsonValue>, provisional = false) {
  const ref = noteConfigRef(noteId);
  const previous = await core.readRecord<Record<string, JsonValue>>('states', ref);
  const value = initial === undefined ? previous?.value ?? {} : { ...initial, ...previous?.value };
  const config = !previous || initial !== undefined || JSON.stringify(value) !== JSON.stringify(previous.value)
    ? await core.writeRecord('states', ref, value, { expectedRevision: previous?.revision ?? null, ...(!previous && provisional && initial === undefined ? {provisionalFor:noteId} : {}) }) : previous;
  return { ref, value: config.value };
}

export function validateModelData(contract: NoteExecutableContract, state: JsonValue, config: JsonValue) {
  if (contract.model?.config && !capabilityValidator({ ...contract.model.config.schema, required: [] })(config)) throw new Error('Note config does not match the executable model schema');
  assertPortableNoteConfig(contract, config);
}

/** Prepare default initialization without writing anything. The caller commits these with code. */
export function modelPublicationWrites(note: NoteRecord, contract: NoteExecutableContract,
  state: RecordSnapshot<JsonValue>, config: RecordSnapshot<JsonValue> | undefined,
  prepared: readonly RecordCommitWrite[] = []): RecordCommitWrite[] {
  const writes = [...prepared];
  const find = (key: string) => writes.find(write => write.table === 'states' && write.key === key);
  const preparedState = find(note.stateRef);
  let stateValue = (preparedState ? preparedState.value : state.value) as JsonValue;
  const preparedConfig = find(noteConfigRef(note.id));
  let configValue = (preparedConfig ? preparedConfig.value : config?.value ?? {}) as JsonValue;
  if (!note.codeVersion && contract.model?.config && (!config || config.provisionalFor === note.id) && !find(noteConfigRef(note.id))) {
    configValue = contract.model.config.defaults;
    writes.push({ table: 'states', key: noteConfigRef(note.id), expectedRevision: config?.revision ?? null, value: configValue });
  }
  validateModelData(contract, stateValue, configValue);
  return writes;
}

export function modelConfigReady(contract: NoteExecutableContract | undefined, config: JsonValue) {
  return contract?.model?.config ? capabilityValidator(contract.model.config.schema)(config) : true;
}

/** The active executable model is the sole configuration-requirement source. */
export function requiredConfigFields(note: NoteRecord | undefined): readonly string[] {
  const contract = note && readableExecutableContract(note);
  const config = contract?.model?.config;
  if (!config) return [];
  const required = (config.schema.required as string[] | undefined) ?? [];
  const defaults = config.defaults ?? {};
  const properties = (config.schema.properties ?? {}) as Record<string, Record<string, unknown>>;
  return required.filter(key => {
    if (!Object.hasOwn(defaults, key)) return true;
    const def = defaults[key];
    const prop = properties[key];
    if (def === '' && prop?.type === 'string' && !(typeof prop.minLength === 'number' && prop.minLength > 0)) return false;
    if (Array.isArray(def) && def.length === 0 && prop?.type === 'array' && !(typeof prop.minItems === 'number' && prop.minItems > 0)) return false;
    return true;
  });
}

export async function noteConfigReady(core: Pick<CoreStore, 'readRecord' | 'getNote'>, noteId: string, contract?: NoteExecutableContract) {
  const note = await core.getNote(noteId);
  const current = contract ?? (note && readableExecutableContract(note.value));
  const config = await core.readRecord<Record<string, JsonValue>>('states', noteConfigRef(noteId));
  return modelConfigReady(current, config?.value ?? {});
}

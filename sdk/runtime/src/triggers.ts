import type { JsonValue } from './types';
import type { ResourceRequest } from './resources';
import { capabilityDefinition, operationTarget, type AnyOperation } from './capabilities';
import { assertJson, freezeJson } from './json-value';

export type NoteTriggerSource = { noteId: string } | { resource: ResourceRequest };
export type NoteTriggerOn = { type: 'install' } | { type: 'interval'; everyMs: number }
  | { type: 'event'; source: NoteTriggerSource; name: string };
export interface NoteTriggerDeclaration {
  id: string;
  on: NoteTriggerOn;
  run: AnyOperation<'mutation' | 'action'>;
  input?: JsonValue;
}
export interface NoteTriggerContract {
  id: string;
  on: NoteTriggerOn;
  target: { kind: 'mutation' | 'action'; name: string };
  input?: JsonValue;
}
const triggerKey = Symbol.for('worka.note-triggers.v3');
export interface NoteTriggers { readonly [triggerKey]: { note: unknown; declarations: readonly NoteTriggerDeclaration[] } }
export function defineTriggers(note: unknown, declarations: readonly NoteTriggerDeclaration[]): NoteTriggers {
  if (!Array.isArray(declarations) || declarations.length > 32) throw new Error('A note may declare at most 32 triggers');
  const ids = new Set<string>();
  const captured = declarations.map(entry => {
    if (!entry || !/^[A-Za-z][A-Za-z0-9_.-]{0,127}$/.test(entry.id) || ids.has(entry.id)) throw new Error('Triggers require distinct stable ids');
    ids.add(entry.id);
    if (Object.keys(entry).some(key => !['id', 'on', 'run', 'input'].includes(key))) throw new Error('Unknown trigger field');
    const definition = capabilityDefinition(entry.run);
    if (!definition || definition.model !== note || !['mutation', 'action'].includes(definition.kind)) throw new Error('Triggers require this note’s mutation or action reference');
    const on = entry.on;
    if (!on || !['install', 'interval', 'event'].includes(on.type)) throw new Error('Unsupported trigger source');
    const allowed = on.type === 'install' ? ['type'] : on.type === 'interval' ? ['type', 'everyMs'] : ['type', 'source', 'name'];
    if (Object.keys(on).some(key => !allowed.includes(key))) throw new Error('Unknown trigger source field');
    if (on.type === 'interval' && (!Number.isSafeInteger(on.everyMs) || on.everyMs < 1)) throw new Error('Trigger interval must be a positive integer');
    if (on.type === 'event') {
      if (entry.input !== undefined) throw new Error('Event triggers receive the event payload, not static input');
      if (typeof on.name !== 'string' || !on.name.trim()) throw new Error('An event trigger requires its event name');
      const source = on.source;
      if (!source || typeof source !== 'object' || Object.keys(source).length !== 1
        || !('noteId' in source && typeof source.noteId === 'string' && source.noteId.length > 0)
          && !('resource' in source && source.resource && typeof source.resource.name === 'string' && source.resource.name.length > 0))
        throw new Error('Invalid event source locator');
    }
    const input = entry.input === undefined ? undefined : freezeJson(entry.input);
    return Object.freeze({ id: entry.id, on: freezeJson(on), run: entry.run, ...(input === undefined ? {} : { input }) });
  });
  return Object.freeze({ [triggerKey]: Object.freeze({ note, declarations: Object.freeze(captured) }) });
}
export function triggerContracts(value: unknown, note: unknown): NoteTriggerContract[] {
  const captured = value && typeof value === 'object' ? (value as NoteTriggers)[triggerKey] : undefined;
  if (!captured || captured.note !== note) throw new Error('Triggers must be declared with this note.triggers');
  return captured.declarations.map(entry => {
    const target = operationTarget(entry.run, note, ['mutation', 'action']) as NoteTriggerContract['target'];
    const input = entry.on.type === 'event' ? undefined : entry.input ?? {};
    if (input !== undefined) {
      assertJson(input);
      // Validate static input at publication; execution parses the original wire
      // value once, so transformations are never applied twice.
      const definition = capabilityDefinition(entry.run)!;
      if (!definition.input!.safeParse(input).success) throw new Error(`Invalid input for trigger ${entry.id}`);
    }
    return { id: entry.id, on: entry.on, target, ...(input === undefined ? {} : { input }) };
  });
}

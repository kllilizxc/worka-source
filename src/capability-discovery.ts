import type { CapabilitySelector, JsonSchema, NoteCapabilities, NoteCapability } from '@dsh-workbench/runtime/internal';
import type { SkillConnectionView } from './skill-connection-model';
import { HttpError } from './http/status-error';

const kinds = ['queries', 'actions', 'events'] as const;
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const bounded = (text: string) => text.length <= 240 ? text : `${text.slice(0, 239)}…`;
function typeLabel(value: unknown): string {
  if (!record(value)) return 'JSON';
  if (Array.isArray(value.enum)) return value.enum.length <= 3 ? value.enum.map(item => JSON.stringify(item)).join('|') : 'enum';
  if ('const' in value) return JSON.stringify(value.const);
  if (Array.isArray(value.type)) return value.type.join('|');
  if (typeof value.type === 'string') return value.type;
  if (record(value.properties)) return 'object';
  if (Array.isArray(value.anyOf) || Array.isArray(value.oneOf)) return 'union';
  return 'JSON';
}
/** An outline for choosing a capability, never an alternative schema interpreter. */
export function schemaSummary(schema: JsonSchema | undefined): string | undefined {
  if (!schema) return;
  if (!record(schema.properties)) return bounded(typeLabel(schema));
  const required = new Set(Array.isArray(schema.required) ? schema.required : []);
  const fields = Object.entries(schema.properties);
  return bounded(`{ ${fields.slice(0, 12).map(([name, value]) => `${name}${required.has(name) ? '' : '?'}: ${typeLabel(value)}`).join(', ')}${fields.length > 12 ? ', …' : ''} }`);
}
export function capabilitySummary(capability: NoteCapability): NoteCapability {
  const { inputSchema, outputSchema, input, output, read, ...metadata } = capability;
  const inputSummary = schemaSummary(inputSchema) ?? (input ? bounded(input) : undefined);
  const outputSummary = schemaSummary(outputSchema) ?? (output ? bounded(output) : undefined);
  return { ...metadata, description: bounded(metadata.description), ...(inputSummary ? { input: inputSummary } : {}), ...(outputSummary ? { output: outputSummary } : {}) };
}
export function compactCapabilities(capabilities: NoteCapabilities, target: { noteId: string }): NoteCapabilities {
  return Object.fromEntries(kinds.map(kind => [kind, capabilities[kind].map(capability => ({ ...capabilitySummary(capability),
    read: { method: 'note.interface', input: { noteId: target.noteId, kind, name: capability.name } },
  }))])) as unknown as NoteCapabilities;
}
export function capabilityDetail(capabilities: NoteCapabilities, selector: CapabilitySelector): NoteCapability & CapabilitySelector {
  const found = capabilities[selector.kind].find(capability => capability.name === selector.name);
  if (!found) throw new HttpError(404, '公开接口不存在或当前不可用');
  const { input, output, read, ...exact } = found;
  return { ...exact, kind: selector.kind };
}
export function compactRelation<T extends SkillConnectionView>(relation: T): T {
  return { ...relation, nodes: relation.nodes.map(node => ({ ...node,
    available: compactCapabilities(node.available, { noteId: node.noteId }),
  })) };
}

/** Prefer the normal interface while retaining private capabilities in discovery. */
export const privateLast = <T extends {visibility?: string}>(items: readonly T[]): T[] =>
  [...items].sort((a,b) => Number(a.visibility === 'private') - Number(b.visibility === 'private'));

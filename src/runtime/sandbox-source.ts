/** The entire SDK and author module are bundled into one realm-local module. */
export function createSandboxEntrySource(actionsSource: string): string {
  return `import * as noteModule from ${JSON.stringify(actionsSource)};
import { describeCapabilities, capabilityDefinition, validateNoteModel, checkNoteModel, afterImportNoteModel, assertJson } from '@dsh-workbench/runtime/internal';
export const workaSandboxABI = 3;
let contract;
export async function dispatch(request, context) {
  contract ??= describeCapabilities(noteModule);
  if (request.method === 'describe') return contract;
  if (request.method === 'event') {
    const definition = Object.values(noteModule).map(capabilityDefinition).find(value => value?.kind === 'event' && value.name === request.name);
    if (!definition) throw new Error('Undeclared note event: ' + request.name);
    const value = await definition.output.parseAsync(request.input); assertJson(value); return value;
  }
  if (request.method === 'validate') { await validateNoteModel(noteModule.note, context); return null; }
  if (request.method === 'check') return checkNoteModel(noteModule.note, request.name, context);
  if (request.method === 'afterImport') return afterImportNoteModel(noteModule.note, context);
  if (request.method !== 'execute') throw new Error('Unknown sandbox operation');
  const value = Object.hasOwn(noteModule, request.name) ? noteModule[request.name] : undefined;
  const definition = capabilityDefinition(value);
  if (!definition?.execute || definition.kind !== context.executionKind) throw new Error('Unknown operation or execution kind: ' + request.name);
  const result = await definition.execute(request.input, context); assertJson(result); return result;
}
`;
}

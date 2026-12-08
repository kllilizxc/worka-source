import { resolve } from 'node:path';
import { searchReferenceFiles } from './discovery';
import { ensureMemoryReader } from './memory-reader';
import { resolveReferenceInitialState } from './initial-state';
import { ExternalFsIsolation } from '../../src/external-fs';
import type { WorkaExtensionHost, ResourceDefinition } from '../../src/host';
import { registerReferenceResources, inspectReferenceResource } from './provider';
import { registerDomainProvider } from '../adapter-registration';

export function registerReferenceFiles(host: WorkaExtensionHost, packageRoot = resolve(import.meta.dirname, '../..')) {
  const externalFs = new ExternalFsIsolation({ packageRoot });
  const resources: Record<string, ResourceDefinition> = {};
  const closeWatchers = registerReferenceResources({
    register: (name, definition) => { resources[name.slice('extension.reference.'.length)] = definition; return () => {}; },
  }, host.app.core, externalFs);
  const close = async () => {
    closeWatchers();
    await externalFs.close();
  };
  return registerDomainProvider(host, 'reference', scope => {
    scope.add(host.notePorts.discovery.register((query, caller, notes) => searchReferenceFiles(host, query, caller, notes)));
    scope.add(host.notePorts.initialState.register(initial => resolveReferenceInitialState(initial, host.dataRoot, packageRoot)));
    scope.add(host.notePorts.memoryReader.register((memoryRoot, entries) => ensureMemoryReader({
      core: host.app.core, dispatch: host.app.dispatch,
      memoryRecords: host.app.records({ owner: 'reference-files', collection: 'memory', storagePrefix: 'memory:' }),
      requireEngine: host.app.requireEngine,
      components: host.components,
    }, memoryRoot, entries)));
    return {
      invoke: async (method, input, caller) => {
        if (method !== 'inspectResource' || !caller.noteId) throw new Error('Unsupported reference operation');
        if (typeof input.path !== 'string' || input.title !== undefined && typeof input.title !== 'string') throw new Error('Invalid resource input');
        return inspectReferenceResource(input as { path: string; title?: string }, externalFs);
      },
    };
  }, resources, close);
}

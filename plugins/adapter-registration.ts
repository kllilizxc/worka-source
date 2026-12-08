import type { CloudProducer } from '../src/cloud-quiescence';
import type { Extension, WorkaExtensionHost } from '../src/host';
import { RegistrationScope } from '../src/lifecycle/registrations';
import type { ResourceDefinition } from '../src/resources/types';

const STATELESS_QUIESCENCE: CloudProducer = {
  pause() {},
  inspect: async () => ({ idle: true, nextWakeAt: null }),
  resume() {},
};

/** Trusted packages explicitly acquire typed ports; every acquisition is immediately owned. */
export async function registerDomainProvider(
  host: WorkaExtensionHost,
  name: string,
  install: (scope: RegistrationScope) => (Pick<Extension, 'contextLines'> & Partial<Pick<Extension, 'invoke' | 'quiescence'>>) | void,
  resources?: Record<string, ResourceDefinition>,
  close?: () => void | Promise<void>,
  quiescence?: CloudProducer,
) {
  const scope = new RegistrationScope(name, close);
  try {
    const hooks = install(scope);
    return await host.register(name, {
      ...hooks,
      resources,
      quiescence: quiescence ?? hooks?.quiescence ?? STATELESS_QUIESCENCE,
      invoke: hooks?.invoke ?? (async () => { throw new Error(`Use ${name}'s declared domain ports`); }),
      beginClose: scope.beginClose,
      close: scope.close,
    });
  } catch (error) {
    try { await scope.close(); }
    catch (cleanupError) { throw new AggregateError([error, cleanupError], `${name} registration failed`); }
    throw error;
  }
}

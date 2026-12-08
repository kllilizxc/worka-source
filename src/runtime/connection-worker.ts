import { pathToFileURL } from 'node:url';
import * as nodeModule from 'node:module';
import * as connection from '../../sdk/runtime/src/connection';
import { runConnection, type ConnectionEvent } from '../../sdk/runtime/src/connection';
import { RpcPeer, createLineRpcTransport } from './rpc';
import { bindStdioWorkerProcess, onReadableDisconnect } from './stdio-worker-lifecycle';
import type { ProcessReadable, ProcessWritable } from './types';

/**
 * Child process for one connection.ts run. The script lives in the
 * connection's workspace, outside any package, so the SDK module it imports
 * is provided here. All note calls go back to the host for authorization.
 */
export async function runConnectionWorker(modulePath: string, stdin: ProcessReadable, stdout: ProcessWritable) {
  const bun = (globalThis as { Bun?: { plugin(plugin: { name: string; setup(build: { module(name: string, load: () => { exports: Record<string, unknown>; loader: 'object' }): void }): void }): void } }).Bun;
  const sdkNames = new Set(['@dsh-workbench/runtime/connection', '@realiz3r/worka-runtime/connection', '@realiz3r/worka/connection']);
  if (bun) {
    bun.plugin({ name: 'worka-connection', setup(build) {
      for (const name of sdkNames) build.module(name, () => ({ exports: { ...connection }, loader: 'object' }));
    } });
  } else {
    // Connection workspaces are outside node_modules. Supply the already loaded
    // SDK to Node's ESM resolver, just as the Bun worker does above.
    const key = 'worka.connection.worker.sdk';
    Reflect.set(globalThis, Symbol.for(key), connection);
    const source = Object.keys(connection).filter(name => /^[A-Za-z_$][\w$]*$/.test(name))
      .map(name => `export const ${name} = globalThis[Symbol.for(${JSON.stringify(key)})][${JSON.stringify(name)}];`).join('\n');
    const url = `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`;
    nodeModule.registerHooks({ resolve(specifier, context, nextResolve) {
      return sdkNames.has(specifier) ? { url, shortCircuit: true } : nextResolve(specifier, context);
    } });
  }
  const peer = new RpcPeer(createLineRpcTransport(stdin, stdout));
  peer.setRequestHandler(async (method, params) => {
    if (method !== 'run') throw new Error(`Unknown connection worker method: ${method}`);
    const module = await import(pathToFileURL(modulePath).href) as { default?: unknown };
    return runConnection(module.default, (params as { event: ConnectionEvent }).event, {
      state: { read: () => peer.request('state.read', {}), update: request => peer.request('state.update', request) },
      decide: request => peer.request('decide', request),
      describe: () => peer.request('describe', {}),
      query: request => peer.request('query', request),
      action: request => peer.request('action', request),
    });
  });
  let shutdownTask: Promise<void> | undefined;
  const shutdown = () => shutdownTask ??= (async () => {
    offDisconnect();
    await peer.close(new Error('Connection worker disconnected')).catch(() => {});
  })();
  const offDisconnect = onReadableDisconnect(stdin, () => {
    void shutdown();
  });
  return { shutdown };
}

export async function runConnectionWorkerFromArgv() {
  const modulePath = process.argv[2];
  if (!modulePath) throw new Error('connection worker needs the connection.ts path');
  const stdin = process.stdin as unknown as ProcessReadable;
  const worker = await runConnectionWorker(modulePath, stdin, process.stdout as unknown as ProcessWritable);
  bindStdioWorkerProcess(stdin, () => worker.shutdown());
}

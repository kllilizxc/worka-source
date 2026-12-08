import { defaultWorkbenchClient, type RpcOutput, type WorkbenchClient } from './api';
import { createSharedRead } from './shared-read';
const catalogs = new WeakMap<WorkbenchClient, (signal: AbortSignal) => Promise<RpcOutput<'schedule.models'>>>();
export function readModelCatalog(signal: AbortSignal, client = defaultWorkbenchClient) {
  let read = catalogs.get(client);
  if (!read) { read = createSharedRead(signal => client.rpc('schedule.models', {}, { signal })); catalogs.set(client, read); }
  return read(signal);
}

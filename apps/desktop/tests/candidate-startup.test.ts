import { expect, test } from 'bun:test';
import { startRuntimeHost } from '../src/candidate-startup';

test('candidate commits before even a permanently stalled agent download', async () => {
  const events: string[] = [];
  await startRuntimeHost({candidate:true, preparePlugins:async()=>{events.push('plugins');}, start:async()=>{events.push('host');}, commit:async()=>{events.push('verified');},
    updateAgents:()=>{events.push('download');return new Promise<void>(()=>{});}, report:()=>{events.push('error');}});
  expect(events).toEqual(['plugins','host','verified','download']);
});
test('normal startup awaits agent updates, and a failed candidate never starts them', async () => {
  const events: string[]=[];
  await startRuntimeHost({candidate:false, preparePlugins:async()=>{events.push('plugins');}, updateAgents:async()=>{events.push('update');}, start:async()=>{events.push('host');}, commit:async()=>{events.push('commit');}, report:()=>{}});
  expect(events).toEqual(['plugins','update','host']);
  await expect(startRuntimeHost({candidate:true, preparePlugins:async()=>{}, updateAgents:async()=>{events.push('unexpected');}, start:async()=>{}, commit:async()=>{throw Error('verification failed');}, report:()=>{}})).rejects.toThrow('verification failed');
  expect(events).toEqual(['plugins','update','host']);
});
test('a failed deferred download is reported after the healthy candidate commits', async () => {
  const events: string[]=[];
  await startRuntimeHost({candidate:true, preparePlugins:async()=>{}, start:async()=>{events.push('host');}, commit:async()=>{events.push('committed');},
    updateAgents:async()=>{throw Error('offline');}, report:error=>{events.push((error as Error).message);}});
  await Promise.resolve();
  expect(events).toEqual(['host','committed','offline']);
});

test('plugin preparation failure prevents candidate startup, commit and deferred downloads', async () => {
  const events: string[] = [];
  await expect(startRuntimeHost({ candidate: true,
    preparePlugins: async () => { throw Error('plugin upgrade failed'); },
    start: async () => { events.push('host'); }, commit: async () => { events.push('commit'); },
    updateAgents: async () => { events.push('download'); }, report: () => {},
  })).rejects.toThrow('plugin upgrade failed');
  expect(events).toEqual([]);
});

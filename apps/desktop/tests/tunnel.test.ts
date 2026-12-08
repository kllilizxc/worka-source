import {test,expect} from 'bun:test';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Host} from '../src/host';

test('desktop uses its bundled tunnel independently of the launching shell',async()=>{
 const directory=await mkdtemp(join(tmpdir(),'worka-tunnel-env-'));
 const previous=process.env.WORKA_TUNNEL_BINARY;
 try{
  process.env.WORKA_TUNNEL_BINARY='/unexpected/launch-time-tunnel';
  await mkdir(join(directory,'bin'));await writeFile(join(directory,'bin/worka-tunnel'),'fixture');
  const host=new Host(directory,join(directory,'home'),'patch','workspace',()=>{});
  expect(host.environment().WORKA_TUNNEL_BINARY).toBe(join(directory,'bin/worka-tunnel'));
  expect(process.env.WORKA_TUNNEL_BINARY).toBe('/unexpected/launch-time-tunnel');
  await rm(join(directory,'bin/worka-tunnel'));
  expect(host.environment().WORKA_TUNNEL_BINARY).toBe('/unexpected/launch-time-tunnel');
 }finally{if(previous===undefined)delete process.env.WORKA_TUNNEL_BINARY;else process.env.WORKA_TUNNEL_BINARY=previous;await rm(directory,{recursive:true,force:true})}
});

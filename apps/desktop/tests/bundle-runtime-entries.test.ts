import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { bundleRuntimeEntries } from '../scripts/runtime-payload.mjs';

test('bundled launcher retains CLI behavior and bundled SQLite workers start and close', async () => {
 const source = resolve(import.meta.dir, '../.runtime');
 const temp = await mkdtemp(join(tmpdir(), 'worka-runtime-entries-test-'));
 try {
  const modules = join(temp, 'node_modules'), original = join(source, 'node_modules/@deepseek-ai/dsh');
  const target = join(modules, '@deepseek-ai/dsh');
  const workers = join(modules, '@realiz3r/worka/dist');
  await mkdir(dirname(target), { recursive: true }); await mkdir(workers, { recursive: true });
  await cp(original, target, { recursive: true });
  for (const name of ['record-worker.js', 'record-worker-runtime.js', 'execution-worker.js', 'execution-worker-runtime.js', 'worker.js', 'connection-worker.js'])
   await cp(join(source, 'worka/dist', name), join(workers, name));
  const link = async (name: string) => {
   const dest = join(modules, name); await mkdir(dirname(dest), { recursive: true });
   await symlink(join(source, 'node_modules', name), dest, process.platform === 'win32' ? 'junction' : 'dir');
  };
  for (const name of await readdir(join(source, 'node_modules'))) {
   if (name.startsWith('.')) continue;
   if (name.startsWith('@')) {
    for (const child of await readdir(join(source, 'node_modules', name))) {
     const scoped = name + '/' + child;
     if (scoped !== '@deepseek-ai/dsh' && scoped !== '@realiz3r/worka') await link(scoped);
    }
   } else await link(name);
  }
  await mkdir(join(temp, 'bin'), { recursive: true });
  const bun = process.execPath;
  if (process.platform === 'win32') await cp(bun, join(temp, 'bin/bun.exe'));
  else await symlink(bun, join(temp, 'bin/bun'));
  const result = await bundleRuntimeEntries(temp);
  expect(result?.workers).toHaveLength(6);
  const node = Bun.which('node'); if (!node) throw new Error('Node required');
  for (const arg of ['--version', '--help']) {
   expect(execFileSync(node, [join(target, 'lib/bin.js'), arg], { encoding: 'utf8' }))
    .toBe(execFileSync(node, [join(original, 'lib/bin.js'), arg], { encoding: 'utf8' }));
  }
  const probe = `import {Worker} from 'node:worker_threads';
   async function check(file,path){const w=new Worker(file,{execArgv:[]});try{for(const [id,op,args] of [[1,'init',{path}],[2,'close',{}]]){
    const result=new Promise((resolve,reject)=>{w.once('message',resolve);w.once('error',reject)});w.postMessage({id,op,args});const value=await result;if(value.error||value.id!==id)throw Error(JSON.stringify(value));
   }}finally{await w.terminate()}}
   await check(process.argv[1],process.argv[3]);await check(process.argv[2],process.argv[4]);`;
  execFileSync(node, ['--input-type=module', '-e', probe, join(workers, 'record-worker.js'), join(workers, 'execution-worker.js'), join(temp, 'record.sqlite'), join(temp, 'execution.sqlite')], { timeout: 20_000, stdio: 'pipe' });
  expect((await readFile(join(workers, 'worker.js'), 'utf8')).length).toBeGreaterThan(0);
 } finally { await rm(temp, { recursive: true, force: true }); }
}, 60_000);

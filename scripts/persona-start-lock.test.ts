import { expect, test } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { withPersonaStartLock } from './persona-start-lock';

test('serializes independent launcher processes and releases on error',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'persona-lock-')), lock=join(dir,'lock'), log=join(dir,'events');
  try {
    const module=resolve(import.meta.dir,'persona-start-lock.ts');
    const source=`import {appendFileSync} from 'node:fs'; import {withPersonaStartLock} from ${JSON.stringify(module)}; await withPersonaStartLock(${JSON.stringify(lock)},async()=>{ appendFileSync(${JSON.stringify(log)},'start\\n'); await Bun.sleep(100); appendFileSync(${JSON.stringify(log)},'end\\n'); });`;
    const run=()=>new Promise<number>(done=>{ const child=spawn(process.execPath,['-e',source],{stdio:'ignore'}); child.on('close',code=>done(code??1)); });
    expect(await Promise.all([run(),run(),run()])).toEqual([0,0,0]);
    expect(readFileSync(log,'utf8').trim().split('\n')).toEqual(['start','end','start','end','start','end']);
    await expect(withPersonaStartLock(lock,async()=>{throw Error('failure')})).rejects.toThrow('failure');
    expect(await withPersonaStartLock(lock,async()=>42)).toBe(42);
  } finally {rmSync(dir,{recursive:true,force:true});}
});
test('reports a crashed owner without deleting its lock',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'persona-lock-stale-')), lock=join(dir,'lock');
  try {
    mkdirSync(lock); writeFileSync(join(lock,'owner.json'),JSON.stringify({pid:99999999,started:'old process'}));
    await expect(withPersonaStartLock(lock,async()=>0,1500)).rejects.toThrow('Stale persona startup lock');
    expect(readFileSync(join(lock,'owner.json'),'utf8')).toContain('old process');
  } finally {rmSync(dir,{recursive:true,force:true});}
});

test('does not remove a lock held by a live process',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'persona-lock-live-')), lock=join(dir,'lock');
  try {
    const started=spawnSync('ps',['-p',String(process.pid),'-o','lstart='],{encoding:'utf8'}).stdout.trim();
    mkdirSync(lock); writeFileSync(join(lock,'owner.json'),JSON.stringify({pid:process.pid,started}));
    await expect(withPersonaStartLock(lock,async()=>0,250)).rejects.toThrow('Timed out');
    expect(readFileSync(join(lock,'owner.json'),'utf8')).toContain(started);
  } finally {rmSync(dir,{recursive:true,force:true});}
});

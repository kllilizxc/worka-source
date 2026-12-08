import { expect, test } from 'bun:test';
import { finalizeAppRecovery } from '../src/app-recovery-finalize';

test('recovery keeps its journal until backup indexing and failure state both succeed',async()=>{
  const calls:string[]=[];let failRecord=true,failState=false;
  const operations={
    record:async(id:string)=>{calls.push(`record:${id}`);if(failRecord)throw Error('index unavailable');},
    markFailed:async(message:string)=>{calls.push(`failed:${message}`);if(failState)throw Error('state unavailable');},
    complete:async()=>{calls.push('complete');},
  };
  await expect(finalizeAppRecovery('round','reason',operations)).rejects.toThrow('index unavailable');
  expect(calls).toEqual(['record:round']);calls.length=0;
  failRecord=false;failState=true;
  await expect(finalizeAppRecovery('round','reason',operations)).rejects.toThrow('state unavailable');
  expect(calls).toEqual(['record:round','failed:reason']);calls.length=0;
  failState=false;await finalizeAppRecovery('round','reason',operations);
  expect(calls).toEqual(['record:round','failed:reason','complete']);
});

test('an older compatible host without recovery IPC keeps its receipt and completes failure state',async()=>{
  const calls:string[]=[];
  await finalizeAppRecovery('round','reason',{
    record:async()=>{calls.push('record');throw Error('不支持的桌面操作');},
    legacy:()=>calls.push('legacy'),
    markFailed:async()=>{calls.push('failed');},
    complete:async()=>{calls.push('complete');},
  });
  expect(calls).toEqual(['record','legacy','failed','complete']);
});

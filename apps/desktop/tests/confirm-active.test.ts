import {expect,test} from 'bun:test';
import {confirmActiveWork} from '../src/confirm-active';

test('idle work dismisses a pending confirmation without stopping it', async () => {
  let calls=0, aborted=false;
  const result=await confirmActiveWork(async()=>++calls<3, signal=>new Promise(resolve=>{
    signal.addEventListener('abort',()=>{aborted=true;resolve(false);},{once:true});
  }), 1);
  expect(result).toBe(true);expect(calls).toBe(3);expect(aborted).toBe(true);
});

test('an explicit cancellation or stop decision wins while work is active', async () => {
  expect(await confirmActiveWork(async()=>true,async()=>false,1)).toBe(false);
  expect(await confirmActiveWork(async()=>true,async()=>true,1)).toBe(true);
  expect(await confirmActiveWork(async()=>false,async()=>{throw Error('unexpected dialog');},1)).toBe(true);
});

test('a failed activity read does not dismiss the confirmation', async () => {
  let calls=0;
  const result=await confirmActiveWork(async()=>{if (++calls===1) return true;throw Error('unavailable');}, async signal=>{
    await new Promise(resolve=>setTimeout(resolve,10));expect(signal.aborted).toBe(false);return false;
  },1);
  expect(result).toBe(false);expect(calls).toBeGreaterThan(1);
});

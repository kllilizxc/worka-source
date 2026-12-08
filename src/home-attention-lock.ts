import { SerialLanes } from './execution/serial-lanes';

// Filter decisions and night acknowledgements must see one consistent order.
// Both paths are owned by the same host store, including across class instances.
const lanes = new WeakMap<object,SerialLanes>();
export function withAttentionEvidence<T>(store:object, operation:()=>Promise<T>):Promise<T> {
  let lane=lanes.get(store);
  if(!lane){lane=new SerialLanes();lanes.set(store,lane);}
  return lane.run('evidence',operation);
}

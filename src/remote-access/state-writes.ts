import {createHash} from 'node:crypto';
import type {CoreStore} from '../core/store';
import type {RecordSnapshot} from '../core/types';
import {RevisionConflictError} from '../core/store-errors';
import {SerialLanes} from '../execution/serial-lanes';
import {canonical} from '../resources/types';
import {RemoteAccessError,type RemoteJson} from '../../sdk/remote-access/src';

interface Receipt {fingerprint:string;state:'pending'|'complete'|'conflict';createdAt:number;revision?:string}
type Ledger=Record<string,Receipt>;
export interface StateWrite {
  noteId:string;stateRef:string;actor:string;requestId:string;baseRevision:string;patch:Record<string,RemoteJson>;
  /** Runs inside the state's write queue, after competing writes have settled. */
  validate():Promise<void>;
}
const hash=(value:string)=>createHash('sha256').update(value).digest('hex');

/** A durable pending intent plus the state record's atomic provenance makes
 * reconnect retries safe. Uncertain outcomes never cause blind replay. */
export class SharedStateWrites {
  private readonly lanes=new SerialLanes<string>();
  constructor(private readonly core:Pick<CoreStore,'readRecord'|'updateRecord'>){}
  apply(input:StateWrite):Promise<RecordSnapshot<RemoteJson>> {
    return this.lanes.run(input.noteId,async()=>{
      const key=`share-writes:${hash(input.noteId)}`;
      const id=hash(input.actor+'\0'+input.requestId);
      const fingerprint=hash(canonical({baseRevision:input.baseRevision,patch:input.patch}));
      const marker=`shared-write:${id}`;
      let receipt=(await this.core.readRecord<Ledger>('remote_access',key))?.value[id];
      if(receipt&&receipt.fingerprint!==fingerprint)throw new RemoteAccessError('conflict','请求编号已用于其他修改');
      const current=await this.core.readRecord<RemoteJson>('states',input.stateRef);
      if(!current)throw new RemoteAccessError('not-found','便笺状态已不存在');
      if(receipt?.state==='conflict')throw new RemoteAccessError('conflict','原修改发生版本冲突，请核对最新内容后重新编辑');
      if(receipt?.state==='complete')return current;
      if(receipt?.state==='pending'&&current.origin?.deliveryId===marker) {
        await this.save(key,id,{...receipt,state:'complete',revision:current.revision});return current;
      }
      if(receipt&&current.revision!==input.baseRevision)
        throw new RemoteAccessError('conflict','上次保存结果不确定，请刷新核对；没有重复执行修改');
      if(!receipt) {
        receipt={fingerprint,state:'pending',createdAt:Date.now()};
        await this.core.updateRecord<Ledger>('remote_access',key,ledger=>{
          const next={...ledger};
          // Retain recent receipts; old requests still cannot bypass their stale
          // base revision after retention. Never discard an unresolved intent.
          for(const [entry,value]of Object.entries(next))if(value.state!=='pending'&&value.createdAt<Date.now()-7*86400_000)delete next[entry];
          if(Object.keys(next).length>=4096)throw new RemoteAccessError('capacity','此便笺保存记录较多，请稍后重试');
          next[id]=receipt!;return next;
        });
      }
      try {
        const result=await this.core.updateRecord<RemoteJson>('states',input.stateRef,async value=>{
          await input.validate();
          if(value===null||typeof value!=='object'||Array.isArray(value))throw new RemoteAccessError('invalid-input','此状态不支持字段修改');
          return {...value,...input.patch};
        },{expectedRevision:input.baseRevision,origin:{chain:[],deliveryId:marker}});
        await this.save(key,id,{...receipt,state:'complete',revision:result.revision});
        return result;
      }catch(error) {
        if(error instanceof RevisionConflictError) {
          await this.save(key,id,{...receipt,state:'conflict'});
          throw new RemoteAccessError('conflict','内容已被修改，未覆盖最新版本；请核对后重新编辑');
        }
        // Keep pending after I/O errors: the state write may have committed.
        throw error;
      }
    });
  }
  private async save(key:string,id:string,receipt:Receipt) {
    await this.core.updateRecord<Ledger>('remote_access',key,value=>({...value,[id]:receipt}));
  }
}

import type {CoreStore} from '../core/store';
import {managedPreviewTarget,type ManagedPreviews,type ManagedPreviewTarget} from '../preview/managed-target';
import {RemoteAccessError,type RemotePrincipal} from '../../sdk/remote-access/src';

/** Owner access still pins the managed note/execution binding on every request.
 * Owner credentials never turn this into an arbitrary loopback proxy. */
export async function validateOwnerPreview(core:Pick<CoreStore,'getNote'>,previews:ManagedPreviews,
 noteId:string,target:ManagedPreviewTarget,principal:RemotePrincipal,signal:AbortSignal){
 signal.throwIfAborted();
 if(principal.kind!=='owner-device')throw new RemoteAccessError('forbidden','需要主人设备授权');
 const current=await managedPreviewTarget(previews,noteId,{key:target.key});
 const note=(await core.getNote(noteId))?.value;
 if(!note||note.archived||!note.codeVersion)throw new RemoteAccessError('not-found','便笺已不可用');
 if(!target.alive()||current.executionId!==target.executionId||current.upstream.origin!==target.upstream.origin)throw new RemoteAccessError('closed','预览已重新启动');
 signal.throwIfAborted();
}

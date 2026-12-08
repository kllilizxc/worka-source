import type {CoreStore} from '../../src/core/store';
import type {RuntimeHost} from '../../src/runtime/types';
import {hostDocumentHost} from '../../src/runtime/host-documents';
import {activeExecutableContract} from '../../src/note-capabilities';

/** Read only archive identities/relations from the admitted native publication. */
export async function readNativeArchiveState(host:RuntimeHost,core:Pick<CoreStore,'getNote'>,noteId:string) {
  const row=await core.getNote(noteId);if(!row)return {};
  const note=row.value,contract=activeExecutableContract(note);
  const actions=new Set(contract?.actions.map(action=>action.name)??[]);
  // Graph discovery also visits notes that own no archive collections.
  const ownsCollections=actions.has('removeTodo')&&actions.has('updateStatus')
    || actions.has('archiveTask') || actions.has('archive')&&actions.has('receive');
  if(!ownsCollections)return {};
  const collections=contract!.model?.collections??{};
  const documents=hostDocumentHost(host,core,{noteId,version:note.codeVersion!,caller:{kind:'system'}},'task-archive');
  const state:Record<string,any>={};
  async function pages(collection:string,fields:string[],receive:(row:Record<string,any>)=>void) {
    const definition=collections[collection];if(!definition)throw new Error(`Task archive collection ${collection} is unavailable`);
    const properties=(definition.schema.properties??{}) as Record<string,unknown>;
    const select=fields.filter(field=>Object.hasOwn(properties,field));
    let cursor:string|undefined;
    do {const page=await documents.read(db=>db.page(collection,{select,cursor}));for(const item of page.items)receive(item);cursor=page.next;}while(cursor);
  }
  if(actions.has('removeTodo')&&actions.has('updateStatus')) {
    state.items=[];
    await pages('items',['title','status','archived','featureId','delegation'],item=>state.items.push(item));
  }
  if(actions.has('archiveTask')) {
    state.tasks=[];
    await pages('tasks',['title','archived'],row=>state.tasks.push(row));
  }
  if(actions.has('archive')&&actions.has('receive')) for(const collection of ['candidates','archivedCandidates']) {
    state[collection]=[];
    await pages(collection,['key','title','originNoteId','delegationId','featureId'],item=>state[collection].push(item));
  }
  return state;
}

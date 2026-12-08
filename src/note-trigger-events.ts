import type {CoreStore} from './core/store';
import type {RecordStorageCheck} from './core/record-storage';
import type {NoteTriggerSource} from '../sdk/runtime/src/triggers';
import type {SkillConnectionRecord} from './skill-connection-model';
import {readableExecutableContract} from './note-capabilities';

/** A source locator is not a grant. Cross-note events require the existing relation. */
export async function noteEventChecks(core:CoreStore,source:NoteTriggerSource,name:string,receiverId:string):Promise<RecordStorageCheck[]|undefined> {
  if (!('noteId' in source)) return; // Provider ingress needs its own authenticated durable source.
  const sender=await core.getNote(source.noteId),receiver=await core.getNote(receiverId);
  if (!sender || !receiver || sender.value.archived || !sender.value.codeVersion || receiver.value.archived || !receiver.value.codeVersion) return;
  const declaration=readableExecutableContract(sender.value)?.events.find(event=>event.name===name);
  if (!declaration) return;
  const checks:RecordStorageCheck[]=[{table:'notes',key:sender.key,expectedRevision:sender.revision}];
  if (sender.key===receiver.key) return checks;
  if (declaration.visibility==='private' || !sender.value.desktopId || sender.value.desktopId!==receiver.value.desktopId) return;
  checks.push({table:'notes',key:receiver.key,expectedRevision:receiver.revision});
  for await (const row of core.scanRecords<SkillConnectionRecord>('connections',{prefix:''})) {
    const relation=row.value;
    if (!relation.enabled || relation.archived || relation.desktopId!==sender.value.desktopId || !relation.nodeIds.includes(sender.key) || !relation.nodeIds.includes(receiver.key)) continue;
    if (!relation.subscriptions.some(item=>item.noteId===sender.key && item.events.includes(name))) continue;
    return [...checks,{table:'connections',key:row.key,expectedRevision:row.revision}];
  }
}

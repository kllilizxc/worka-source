import { Database, type DatabaseLike } from './replay-sqlite';
import { textKey } from '../src/core/note-documents';
import type { AuthoringOperation } from '../src/replay-authoring-checks';

/** Match persisted raw records and the marked storage envelope; a business
 * object's own `value` property must never be mistaken for an envelope. */
export function replayRecordValue(raw: string): any {
  const parsed=JSON.parse(raw);
  return parsed?.__dshWorkbenchRecord === 1 ? parsed.value : parsed;
}
const object=(value:unknown):value is Record<string,any>=>!!value && typeof value==='object' && !Array.isArray(value);
const bounded=(value:unknown,limit=1600):unknown=>{
  const text=JSON.stringify(value);
  if(!text || Buffer.byteLength(text)<=limit) return value;
  let bytes=0,excerpt='';
  for(const char of text) {const size=Buffer.byteLength(char);if(bytes+size>limit) break;excerpt+=char;bytes+=size;}
  return {truncated:true,jsonExcerpt:excerpt};
};
export interface ReplayNoteFacts {
  notes: {noteId:string; name?:string; activeVersion?:string; candidateVersion?:string; officialTemplate?:unknown;
    archived:boolean; canvasHidden:boolean; documents: {collection:string;id:string;value:unknown}[];
    dataVersion?:string; generation?:string; documentEvidence:string;
    operations:{method:string;input:unknown;result?:unknown;error?:string}[]}[];
  limitations:string[];
}
function table(db:DatabaseLike,kind:string):string|undefined {
  const row=db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE ? ESCAPE '\\'").get(`u\\_%\\_${kind.replaceAll('_','\\_')}`);
  return row && /^[A-Za-z0-9_]+$/.test(row.name) ? `"${row.name}"` : undefined;
}

/** Read only the measured notes in the disposable replay database. No source
 * reads or new queries/mutations: operation evidence is what the agent ran. */
export function readReplayNoteFacts(stateDb:string,noteIds:readonly string[],operations:readonly AuthoringOperation[]):ReplayNoteFacts {
  const result:ReplayNoteFacts={notes:[],limitations:[
    'Persisted documents prove stored content only, not CRUD controls, automatic calculations, successful queries or restart behaviour.',
    'An active official template is an implementation; its identity does not prove requested behaviour. A candidate is not an active version.',
  ]};
  let payloadBudget=12000;
  const evidenceValue=(value:unknown,limit=1600):unknown=>{
    if(payloadBudget<=0) return {omitted:true,reason:'report payload budget'};
    const observation=bounded(value,Math.min(limit,payloadBudget));
    payloadBudget-=Buffer.byteLength(JSON.stringify(observation) ?? '');
    return observation;
  };
  const db=new Database(stateDb,{readonly:true});
  try {
    db.exec('BEGIN'); // Bind version metadata and persisted generation to one read snapshot.
    const notesTable=table(db,'notes'), documentsTable=table(db,'note_db');
    if(!notesTable) {result.limitations.push('note records unavailable');return result;}
    const ids=[...new Set(noteIds)];
    if(ids.length>8) result.limitations.push('Only the first 8 measured notes are included');
    for(const noteId of ids.slice(0,8)) {
      const raw=db.prepare(`SELECT value FROM ${notesTable} WHERE key=?`).get(noteId);
      if(!raw) {result.limitations.push(`Missing note ${noteId}`);continue;}
      const note=replayRecordValue(raw.value);
      if(!object(note)) continue;
      const observed=operations.filter(op=>op.input.noteId===noteId && ['action.invoke','note.query','note.query.revalidate','call','code.save','code.activate'].includes(op.method));
      const saves=observed.filter(op=>op.method==='code.save' && !op.error && object(op.result) && op.result.ok!==false);
      const last=saves.at(-1)?.result;
      const candidate=typeof note.candidateVersion==='string'?note.candidateVersion:object(last)?last.candidateVersion:undefined;
      const entry:ReplayNoteFacts['notes'][number]={noteId, name:note.name, activeVersion:note.codeVersion,
        ...(typeof candidate==='string'?{candidateVersion:candidate}:{}),
        ...(object(note.officialTemplate)?{officialTemplate:{key:note.officialTemplate.key,hash:note.officialTemplate.hash}}:{}),
        archived:note.archived===true,canvasHidden:note.canvasHidden===true,documents:[],documentEvidence:'model manifest unavailable',
        operations:observed.filter(op=>op.method!=='code.save').slice(-16).map(op=>({method:op.method,input:evidenceValue(op.input,600),result:evidenceValue(op.result),...(op.error?{error:op.error.slice(0,300)}:{})}))};
      result.notes.push(entry);
      if(observed.filter(op=>op.method!=='code.save').length>16) result.limitations.push(`${noteId}: operation evidence limited to last 16 calls`);
      if(!documentsTable) {entry.documentEvidence='document table unavailable';continue;}
      const manifestRow=db.prepare(`SELECT value FROM ${documentsTable} WHERE key=?`).get(`${noteId}/$documents/model`);
      if(!manifestRow) continue;
      const manifest=replayRecordValue(manifestRow.value);
      if(!object(manifest)||!object(manifest.collections)||typeof manifest.dataVersion!=='string') continue;
      const generation=typeof manifest.generation==='string'?manifest.generation:manifest.dataVersion;
      entry.dataVersion=manifest.dataVersion;entry.generation=generation;entry.documentEvidence='current persisted generation (not candidate preview)';
      let remaining=8;
      const collections=Object.keys(manifest.collections);
      if(collections.length>8) result.limitations.push(`${noteId}: collection evidence limited to first 8 collections`);
      for(const collection of collections.slice(0,8)) {
        const prefix=`${noteId}/$documents/${textKey(generation)}/${textKey(collection)}/r/`;
        const rows=db.prepare(`SELECT key, CASE WHEN length(CAST(value AS BLOB))<=16384 THEN value ELSE NULL END AS value FROM ${documentsTable} WHERE key>=? AND key<? ORDER BY key LIMIT ?`).all(prefix,prefix+'\uffff',remaining+1);
        if(rows.length>remaining) result.limitations.push(`${noteId}: persisted document evidence truncated after 8 records`);
        for(const row of rows.slice(0,remaining)) {
          if(row.value===null) {result.limitations.push(`${noteId}: omitted document larger than 16 KiB`);continue;}
          const doc=replayRecordValue(row.value);
          if(object(doc)&&doc.owner===noteId&&doc.collection===collection&&typeof doc.id==='string') entry.documents.push({collection,id:doc.id,value:evidenceValue(doc.value)});
        }
        remaining-=Math.min(remaining,rows.length);
        if(!remaining) break;
      }
    }
    if(payloadBudget<=0) result.limitations.push('Document/call values exhausted the 12,000-byte payload allowance (metadata and omission markers excluded); omitted values remain unverified');
    return result;
  } finally {db.close();}
}

export function noteFactsForJudge(facts:ReplayNoteFacts):string {
  return `实际便笺/数据/调用证据（只读回放副本，不是助手自述）：${JSON.stringify(facts)}\n`+
    '按证据逐项区分：已启用官方模板也是真实实现，不要因没有自写代码判定不存在；只有候选而无 activeVersion 不算启用。'+
    '文档中的 Markdown 表格、公式说明、待计算或手工填写不证明专用控件、自动计算或真实 CRUD。'+
    '只有对应成功调用、读取和数值结果才能支持行为结论；一次落库不证明重启持久性。缺少的行为检查写明未验证，不得推测通过，也不要把缺证据说成已观察到失败。';
}

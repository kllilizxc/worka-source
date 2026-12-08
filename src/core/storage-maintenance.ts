import { DatabaseSync, backup } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, renameSync, unlinkSync, statSync, openSync, closeSync, fsyncSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { SqliteRecordRuntime } from './record-worker-runtime';
import { expiredMutationReceipt, type MutationReceiptRetention } from './mutation-receipt-retention';
import { registerManagedBackup, pruneManagedBackups } from './managed-backups';
import { mutationReceiptExecutionProtected } from './mutation-receipt-retention';

const PREFIX='note-mutation/';
const quote=(s:string)=>`'${s.replaceAll("'","''")}'`;
const payload=(raw:any)=>raw?.__dshWorkbenchRecord===1 ? raw.value : raw;

export function assertDatabaseOffline(path:string):void {
  const result=spawnSync('lsof',['-t','--',path,...['-wal','-shm'].map(s=>path+s).filter(existsSync)],{encoding:'utf8'});
  if (result.error || result.status!==0 && result.status!==1) throw Error('Cannot establish database ownership');
  const owners=(result.stdout??'').trim().split(/\s+/).filter(Boolean).map(Number).filter(pid=>pid!==process.pid);
  if (owners.length) throw Error(`Stop database owners before maintenance: ${owners.join(', ')}`);
}

/** Every canonical non-receipt value and unrelated KV unit must survive byte-for-byte. */
export function businessDigest(db:DatabaseSync):string {
  const hash=createHash('sha256');
  const tables=db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND (name LIKE 'u_%' OR name IN ('units','unit_globals')) ORDER BY name").all() as {name:string}[];
  for (const {name} of tables) {
    hash.update(name+'\0');
    const where=name==='u_workbench_records' ? ` WHERE key<${quote(PREFIX)} OR key>=${quote('note-mutation0')}` : '';
    const columns=(db.prepare(`PRAGMA table_info("${name}")`).all() as {name:string}[]).map(r=>r.name);
    const order=columns.includes('key')?'key':columns[0]!;
    for (const row of db.prepare(`SELECT * FROM "${name}"${where} ORDER BY "${order}"`).iterate()) hash.update(JSON.stringify(row)+'\n');
  }
  return hash.digest('hex');
}

function protection(path:string,db:DatabaseSync) {
  const versions=new Map<string,string>(),active=new Set<string>();
  for (const row of db.prepare('SELECT value FROM u_workbench_notes').iterate()) {
    const note=payload(JSON.parse(String(row.value)));
    if (typeof note?.id==='string' && typeof note.codeVersion==='string') versions.set(note.id,note.codeVersion);
  }
  const executions=join(dirname(path),'executions.sqlite');
  if (existsSync(executions)) {
    const reader=new DatabaseSync(executions,{readOnly:true});
    try {
      if (!reader.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='execution_meta'").get()) throw Error('Execution ownership metadata is unavailable');
      for (const row of reader.prepare('SELECT note_id,status FROM execution_meta').iterate())
        if (typeof row.note_id==='string' && mutationReceiptExecutionProtected(row.status)) active.add(row.note_id);
    } finally {reader.close();}
  }
  return {versions,active};
}

export async function maintainStorage(input:{path:string;apply?:boolean;compact?:boolean;now?:number;retention?:MutationReceiptRetention}) {
  const path=resolve(input.path),now=input.now??Date.now();
  if (!existsSync(path)) throw Error('Database does not exist');
  if (input.apply) assertDatabaseOffline(path);
  const initial=new DatabaseSync(path,{readOnly:true});
  let before:string,keep:ReturnType<typeof protection>;
  try {before=input.apply?businessDigest(initial):'';keep=protection(path,initial);} finally {initial.close();}
  let runtime:SqliteRecordRuntime|undefined,backupPath:string|undefined;
  if (input.apply) {
    runtime=new SqliteRecordRuntime(path);
    if (!backupPath) {
      backupPath=`${path}.maintenance-${now}-${randomUUID()}.sqlite`;
      const reader=new DatabaseSync(path,{readOnly:true});
      try {await backup(reader,backupPath);} finally {reader.close();}
      const check=new DatabaseSync(backupPath,{readOnly:true});
      try {if(Object.values(check.prepare('PRAGMA quick_check').get()??{})[0]!=='ok') throw Error('Backup integrity check failed');} finally {check.close();}
      registerManagedBackup(path,backupPath,now);
    }
  }
  let scanned=0,eligible=0,removed=0,after='';
  const db=new DatabaseSync(path,{readOnly:!input.apply});
  try {
    while (true) {
      const rows=db.prepare(`SELECT key,value FROM u_workbench_records WHERE key${after?'>' : '>='}? AND key<? ORDER BY key LIMIT 512`).all(after||PREFIX,'note-mutation0') as {key:string;value:string}[];
      if (!rows.length) break;
      const writes=[];
      for (const row of rows) {
        const raw=JSON.parse(row.value);scanned++;
        const value=payload(raw);
        const version=keep!.versions.get(value?.noteId);
        // Offline, no old worker remains and version admission prevents retired code from resuming.
        // Unresolved work still protects every current-version receipt.
        const protectedNotes=value?.codeVersion===version?keep!.active:new Set<string>();
        if (expiredMutationReceipt(raw,now,version,protectedNotes,input.retention)) {
          eligible++;
          writes.push({table:'records',key:row.key,delete:true as const,expectedRevision:String(raw.revision)});
        }
      }
      if (input.apply && writes.length) {runtime!.commit(writes);removed+=writes.length;}
      after=rows.at(-1)!.key;
    }
    if (input.apply && businessDigest(db)!==before!) throw Error('Canonical business data changed during receipt maintenance');
  } finally {db.close();runtime?.close();}
  const beforeBytes=statSync(path).size;
  if (input.apply && input.compact) {
    assertDatabaseOffline(path);
    const temp=`${path}.compact-${randomUUID()}`,writer=new DatabaseSync(path);
    try {writer.exec('PRAGMA wal_checkpoint(TRUNCATE)');writer.exec(`VACUUM INTO ${quote(temp)}`);} finally {writer.close();}
    const check=new DatabaseSync(temp,{readOnly:true});
    try {
      if(Object.values(check.prepare('PRAGMA quick_check').get()??{})[0]!=='ok' || businessDigest(check)!==before!) throw Error('Compacted database verification failed');
    } finally {check.close();}
    chmodSync(temp,0o600);
    const fileDescriptor=openSync(temp,'r');try {fsyncSync(fileDescriptor);} finally {closeSync(fileDescriptor);}
    assertDatabaseOffline(path);renameSync(temp,path);
    const directoryDescriptor=openSync(dirname(path),'r');try {fsyncSync(directoryDescriptor);} finally {closeSync(directoryDescriptor);}
    for (const suffix of ['-wal','-shm']) if(existsSync(path+suffix)) unlinkSync(path+suffix);
  }
  if (input.apply) pruneManagedBackups(path,dirname(path),{},now);
  return {path,applied:!!input.apply,scanned,eligible,removed,protectedNoteIds:[...keep!.active],backupPath,businessDigest:input.apply?before!:undefined,businessDataUnchanged:input.apply?true:undefined,beforeBytes,afterBytes:statSync(path).size};
}

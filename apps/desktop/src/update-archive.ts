import { open } from 'node:fs/promises';
import { posix } from 'node:path';
import { inflateRawSync } from 'node:zlib';

const MAX_TOTAL = 8 * 1024 * 1024 * 1024;
const MAX_DIRECTORY = 32 * 1024 * 1024;
const MAX_ENTRIES = 250_000;
function uint64(bytes:Buffer, offset:number):number {
 if(offset < 0 || offset + 8 > bytes.length) throw new Error('Truncated ZIP64 value');
 const value = bytes.readBigUInt64LE(offset);
 if(value > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('ZIP64 value is too large');
 return Number(value);
}
function zip64Extra(extra:Buffer):Buffer | undefined {
 let offset=0, found:Buffer|undefined;
 while(offset<extra.length) {
  if(offset+4>extra.length) throw new Error('Invalid archive extra field');
  const id=extra.readUInt16LE(offset), size=extra.readUInt16LE(offset+2); offset+=4;
  if(offset+size>extra.length) throw new Error('Truncated archive extra field');
  if(id===1) { if(found) throw new Error('Duplicate ZIP64 extra field'); found=extra.subarray(offset,offset+size); }
  offset+=size;
 }
 return found;
}
type Entry={name:string;rawName:string;mode:number;method:number;flags:number;crc:number;compressed:number;uncompressed:number;offset:number};

/** Audit ZIP/ZIP64 central entries and symlinks before passing signed bytes to ditto. */
export async function auditUpdateArchive(path:string):Promise<number> {
 const file=await open(path,'r');
 const read=async (offset:number,size:number)=>{
  if(!Number.isSafeInteger(offset)||!Number.isSafeInteger(size)||offset<0||size<0) throw new Error('Invalid archive range');
  const out=Buffer.alloc(size);const {bytesRead}=await file.read(out,0,size,offset);if(bytesRead!==size)throw new Error('Truncated update archive');return out;
 };
 try {
  const size=(await file.stat()).size, tailLength=Math.min(size,65557), tail=await read(size-tailLength,tailLength);
  let eocd=-1;for(let i=tail.length-22;i>=0;i--){if(tail.readUInt32LE(i)===0x06054b50 && i+22+tail.readUInt16LE(i+20)===tail.length){eocd=i;break;}}
  if(eocd<0 || tail.readUInt16LE(eocd+4)!==0 || tail.readUInt16LE(eocd+6)!==0)throw new Error('Unsupported update archive');
  const eocdOffset=size-tailLength+eocd;
  const diskCount=tail.readUInt16LE(eocd+8),legacyCount=tail.readUInt16LE(eocd+10),legacyLength=tail.readUInt32LE(eocd+12),legacyStart=tail.readUInt32LE(eocd+16);
  let count=legacyCount,length=legacyLength,start=legacyStart, directoryEnd=eocdOffset;
  const isZip64=diskCount===0xffff || legacyCount===0xffff || legacyLength===0xffffffff || legacyStart===0xffffffff;
  if(isZip64) {
   if(eocdOffset<20) throw new Error('Missing ZIP64 locator');
   const locator=await read(eocdOffset-20,20);
   if(locator.readUInt32LE(0)!==0x07064b50 || locator.readUInt32LE(4)!==0 || locator.readUInt32LE(16)!==1) throw new Error('Invalid ZIP64 locator');
   const zip64Offset=uint64(locator,8);
   if(zip64Offset+56>eocdOffset-20) throw new Error('Invalid ZIP64 directory range');
   const record=await read(zip64Offset,56);
   const recordSize=uint64(record,4);
   if(record.readUInt32LE(0)!==0x06064b50 || recordSize<44 || zip64Offset+12+recordSize!==eocdOffset-20 || record.readUInt32LE(16)!==0 || record.readUInt32LE(20)!==0) throw new Error('Invalid ZIP64 directory');
   const perDisk=uint64(record,24);count=uint64(record,32);length=uint64(record,40);start=uint64(record,48);directoryEnd=zip64Offset;
   if(perDisk!==count || diskCount!==0xffff && diskCount!==perDisk || legacyCount!==0xffff && legacyCount!==count || legacyLength!==0xffffffff && legacyLength!==length || legacyStart!==0xffffffff && legacyStart!==start) throw new Error('Inconsistent ZIP64 directory');
  } else if (diskCount!==count) throw new Error('Multi-disk archives are unsupported');
  if(count>MAX_ENTRIES || length>MAX_DIRECTORY || start+length!==directoryEnd || count>Math.floor(length/46)) throw new Error('Unsupported update archive size');
  const central=await read(start,length), entries:Entry[]=[];let offset=0,total=0;
  const names=new Set<string>(),decoder=new TextDecoder('utf-8',{fatal:true});
  const fold=(value:string)=>value.normalize('NFD').toLowerCase();
  const collator=new Intl.Collator('und',{usage:'sort',sensitivity:'base',ignorePunctuation:false});
  for(let i=0;i<count;i++){
   if(offset+46>central.length || central.readUInt32LE(offset)!==0x02014b50)throw new Error('Invalid update archive directory');
   const flags=central.readUInt16LE(offset+8),method=central.readUInt16LE(offset+10),crc=central.readUInt32LE(offset+16),n=central.readUInt16LE(offset+28),extraLength=central.readUInt16LE(offset+30),comment=central.readUInt16LE(offset+32),external=central.readUInt32LE(offset+38),end=offset+46+n+extraLength+comment;
   let compressed=central.readUInt32LE(offset+20),uncompressed=central.readUInt32LE(offset+24),local=central.readUInt32LE(offset+42),disk=central.readUInt16LE(offset+34);
   if(end>central.length || flags & (1|64) || ![0,8].includes(method))throw new Error('Unsupported update archive entry');
   const extra=zip64Extra(central.subarray(offset+46+n,offset+46+n+extraLength));
   let p=0;
   if(uncompressed===0xffffffff){if(!extra)throw new Error('Missing ZIP64 entry size');uncompressed=uint64(extra,p);p+=8;}
   if(compressed===0xffffffff){if(!extra)throw new Error('Missing ZIP64 entry size');compressed=uint64(extra,p);p+=8;}
   if(local===0xffffffff){if(!extra)throw new Error('Missing ZIP64 entry offset');local=uint64(extra,p);p+=8;}
   if(disk===0xffff){if(!extra || p+4>extra.length)throw new Error('Missing ZIP64 disk');disk=extra.readUInt32LE(p);p+=4;}
   if(disk!==0)throw new Error('Multi-disk archives are unsupported');
   const rawName=decoder.decode(central.subarray(offset+46,offset+46+n));
   if(!rawName.startsWith('Worka.app/') || rawName.includes('\\') || rawName.includes('//') || /[\x00-\x1f\x7f]/.test(rawName) || rawName.split('/').some(part=>part==='..'||part==='.') || posix.isAbsolute(rawName))throw new Error('Unsafe update archive path');
   const name=rawName.replace(/\/$/,'');const key=fold(name);if(names.has(key))throw new Error('Duplicate update archive path');names.add(key);
   const mode=(external>>>16)&0xffff,kind=mode&0o170000;if(kind && ![0o100000,0o040000,0o120000].includes(kind))throw new Error('Unsafe update archive entry type');
   total+=uncompressed;if(!Number.isSafeInteger(total)||total>MAX_TOTAL)throw new Error('Oversized update archive');
   entries.push({name,rawName,mode,method,flags,crc,compressed,uncompressed,offset:local});offset=end;
  }
  if(offset!==central.length)throw new Error('Invalid update archive directory length');
  const foldedPaths=entries.map(entry=>fold(entry.name)).sort(collator.compare);
  for(let i=1;i<foldedPaths.length;i++) if(collator.compare(foldedPaths[i-1]!,foldedPaths[i]!)===0) throw new Error('Duplicate update archive path');
  // Bound concurrency and read local header plus known central filename together.
  for(let i=0;i<entries.length;i+=64) await Promise.all(entries.slice(i,i+64).map(async entry=>{
   const rawName=Buffer.from(entry.rawName,'utf8');
   if(entry.offset+30+rawName.length+entry.compressed>start)throw new Error('Archive data overlaps directory');
   const local=await read(entry.offset,30+rawName.length);
   if(local.readUInt32LE(0)!==0x04034b50 || local.readUInt16LE(8)!==entry.method || local.readUInt16LE(6)!==entry.flags || local.readUInt16LE(26)!==rawName.length || !local.subarray(30).equals(rawName))throw new Error('Invalid local archive header');
   const extraLength=local.readUInt16LE(28),dataStart=entry.offset+30+rawName.length+extraLength;
   if(dataStart+entry.compressed>start)throw new Error('Archive data overlaps directory');
   if(!(entry.flags&8)) {
    let compressed=local.readUInt32LE(18),uncompressed=local.readUInt32LE(22);
    if(compressed===0xffffffff || uncompressed===0xffffffff) {
     const extra=zip64Extra(await read(entry.offset+30+rawName.length,extraLength));let p=0;
     if(!extra)throw new Error('Missing local ZIP64 extra field');
     if(uncompressed===0xffffffff){uncompressed=uint64(extra,p);p+=8;}
     if(compressed===0xffffffff){compressed=uint64(extra,p);p+=8;}
    }
    if(compressed!==entry.compressed || uncompressed!==entry.uncompressed || local.readUInt32LE(14)!==entry.crc)throw new Error('Archive local metadata mismatch');
   } else {
    const c=local.readUInt32LE(18),u=local.readUInt32LE(22),crc=local.readUInt32LE(14);
    if(c!==0 && c!==0xffffffff && c!==entry.compressed || u!==0 && u!==0xffffffff && u!==entry.uncompressed || crc!==0 && crc!==entry.crc) throw new Error('Archive local metadata mismatch');
    const use64=c===0xffffffff || u===0xffffffff || entry.compressed>0xffffffff || entry.uncompressed>0xffffffff;
    const descriptorStart=dataStart+entry.compressed, first=await read(descriptorStart,4), hasSignature=first.readUInt32LE(0)===0x08074b50;
    const descriptorLength=(hasSignature?4:0)+4+(use64?16:8);
    if(descriptorStart+descriptorLength>start)throw new Error('Archive descriptor overlaps directory');
    const descriptor=await read(descriptorStart,descriptorLength), base=hasSignature?4:0;
    const actualC=use64?uint64(descriptor,base+4):descriptor.readUInt32LE(base+4), actualU=use64?uint64(descriptor,base+12):descriptor.readUInt32LE(base+8);
    if(descriptor.readUInt32LE(base)!==entry.crc || actualC!==entry.compressed || actualU!==entry.uncompressed)throw new Error('Invalid archive descriptor');
   }
  }));
  const links=entries.filter(entry=>(entry.mode&0o170000)===0o120000).map(entry=>fold(entry.name)).sort(collator.compare);
  const isLink=(name:string)=>{const key=fold(name);let left=0,right=links.length;while(left<right){const middle=(left+right)>>>1;if(collator.compare(links[middle]!,key)<0)left=middle+1;else right=middle;}return left<links.length && collator.compare(links[left]!,key)===0;};
  const targets=new Map<string,string>();
  for(const entry of entries){
   const parts=entry.name.split('/');for(let i=1;i<parts.length;i++)if(isLink(parts.slice(0,i).join('/')))throw new Error('Archive entry traverses a symlink');
   if((entry.mode&0o170000)!==0o120000)continue;
   if(entry.uncompressed>4096 || entry.compressed>8192)throw new Error('Oversized archive symlink');
   const header=await read(entry.offset,30);if(header.readUInt32LE(0)!==0x04034b50)throw new Error('Invalid local archive header');
   const data=await read(entry.offset+30+header.readUInt16LE(26)+header.readUInt16LE(28),entry.compressed);
   const targetBytes=entry.method===0?data:inflateRawSync(data,{maxOutputLength:4096}); if(targetBytes.length!==entry.uncompressed)throw new Error('Invalid archive symlink size');
   const target=decoder.decode(targetBytes);
   if(!target || target.includes('\\') || /[\x00-\x1f\x7f]/.test(target) || posix.isAbsolute(target))throw new Error('Unsafe archive symlink');
   const resolved=posix.normalize(posix.join(posix.dirname(entry.name),target));if(resolved!=='Worka.app' && !resolved.startsWith('Worka.app/'))throw new Error('Archive symlink escapes candidate');
   targets.set(fold(entry.name),target);
  }
  const linkTarget=(name:string):string|undefined=>{const key=fold(name);let left=0,right=links.length;while(left<right){const middle=(left+right)>>>1;if(collator.compare(links[middle]!,key)<0)left=middle+1;else right=middle;}return left<links.length && collator.compare(links[left]!,key)===0 ? targets.get(links[left]!) : undefined;};
  // Resolve target components in filesystem order. A lexical check alone misses
  // `link/..` when link itself points to a shallower directory.
  for(const entry of entries) {
   if((entry.mode&0o170000)!==0o120000)continue;
   const target=targets.get(fold(entry.name))!; let pending=posix.dirname(entry.name).split('/').concat(target.split('/')), path:string[]=[], expansions=0;
   while(pending.length) {
    const part=pending.shift()!; if(!part || part==='.')continue;
    if(part==='..') {if(path.length<=1)throw new Error('Archive symlink escapes candidate');path.pop();continue;}
    path.push(part); if(path[0]!=='Worka.app')throw new Error('Archive symlink escapes candidate');
    const nested=linkTarget(path.join('/')); if(nested!==undefined) {
     if(++expansions>256)throw new Error('Archive symlink cycle or excessive indirection');
     path.pop();pending=nested.split('/').concat(pending);
    }
   }
  }
  return total;
 } finally {await file.close();}
}

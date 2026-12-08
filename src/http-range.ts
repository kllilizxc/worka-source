/** Unsupported/multipart ranges are ignored; a valid but empty range is unsatisfiable. */
export function byteRange(header:string|undefined,length:number):{start:number;end:number}|'unsatisfiable'|undefined {
 if(!header)return;
 const match=/^bytes=(\d*)-(\d*)$/.exec(header.trim());
 if(!match||(!match[1]&&!match[2]))return;
 const start=match[1]?Number(match[1]):Math.max(0,length-Number(match[2]));
 const end=match[1]&&match[2]?Math.min(Number(match[2]),length-1):length-1;
 if(!length||start>=length||start>end)return 'unsatisfiable';
 return {start,end};
}

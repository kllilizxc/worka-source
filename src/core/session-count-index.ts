import {isListedSession} from '../session-list-visibility';
import {shouldNotifyReply} from '../session-notification-policy';
import type {SessionRef} from './types';

type Entry = {id:string;at:number;parent?:string;eligible:boolean;noteId?:string;noteEligible?:boolean;text?:string[];grams?:Set<string>};
type Bucket = 'today'|'yesterday'|'week'|'earlier';
const compare = (a:Entry,b:Entry) => a.at-b.at || (a.id<b.id?-1:a.id>b.id?1:0);
function grams(text:string,n:number) {const result=new Set<string>();for(let i=0;i+n<=text.length;i++)result.add(text.slice(i,i+n));return result;}

/** Incremental aggregate over resident session metadata; reads do not walk history. */
export class SessionCountIndex {
  private readonly entries = new Map<string,Entry>();
  private readonly children = new Map<string,Set<string>>();
  private readonly ordered:Entry[] = [];
  private readonly noteCounts=new Map<string,number>();
  private readonly unreadReplies=new Set<string>();
  private readonly terms=new Map<string,Set<string>>();
  private readonly noteMembers=new Map<string,Set<string>>();
  private archivedSignature = '';
  private excluded = new Set<string>();
  private visible: Entry[] = this.ordered;
  private lower(entry:Entry) {
    let lo=0,hi=this.ordered.length;
    while(lo<hi){const mid=(lo+hi)>>>1;if(compare(this.ordered[mid]!,entry)<0)lo=mid+1;else hi=mid;}
    return lo;
  }
  replace(id:string, value?:SessionRef) {
    const old=this.entries.get(id);
    this.unreadReplies.delete(id);
    if(old){
      if(old.eligible)this.ordered.splice(this.lower(old),1);
      if(old.eligible){
        for(const term of old.grams??[]){const ids=this.terms.get(term);ids?.delete(id);if(!ids?.size)this.terms.delete(term);}
        if(old.noteId){const ids=this.noteMembers.get(old.noteId);ids?.delete(id);if(!ids?.size)this.noteMembers.delete(old.noteId);}
      }
      if(old.noteEligible&&old.noteId){const count=this.noteCounts.get(old.noteId)!-1;if(count)this.noteCounts.set(old.noteId,count);else this.noteCounts.delete(old.noteId);}
      if(old.parent){const children=this.children.get(old.parent);children?.delete(id);if(!children?.size)this.children.delete(old.parent);}
      this.entries.delete(id);
    }
    if(!value){if(this.archivedSignature)this.rebuildArchives(JSON.parse(this.archivedSignature));return;}
    const parent=value.parentSessionId ?? (typeof value.parentId==='string'?value.parentId:undefined);
    const entry:Entry={id,at:Number.isFinite(value.updatedAt)?value.updatedAt:0,parent,
      eligible:isListedSession(value) && value.hasMessages===true && !value.skillConnectionId,
      noteId:value.noteId,noteEligible:!!value.noteId&&isListedSession(value)&&value.hasMessages===true};
    if(entry.eligible){
      entry.text=[value.title,value.lastReplyPreview,...(value.previousTitles??[])].filter((text):text is string=>typeof text==='string').map(text=>text.toLowerCase());
      entry.grams=new Set(entry.text.flatMap(text=>[...grams(text,1),...grams(text,2),...grams(text,3)]));
      for(const term of entry.grams){let ids=this.terms.get(term);if(!ids)this.terms.set(term,ids=new Set());ids.add(id);}
      if(entry.noteId){let ids=this.noteMembers.get(entry.noteId);if(!ids)this.noteMembers.set(entry.noteId,ids=new Set());ids.add(id);}
    }
    this.entries.set(id,entry);
    if(parent){let children=this.children.get(parent);if(!children)this.children.set(parent,children=new Set());children.add(id);}
    if(entry.eligible)this.ordered.splice(this.lower(entry),0,entry);
    if(entry.noteEligible&&entry.noteId)this.noteCounts.set(entry.noteId,(this.noteCounts.get(entry.noteId)??0)+1);
    if(shouldNotifyReply(value) && (value.lastReplyAt??0)>(value.seenReplyAt??0))this.unreadReplies.add(id);
    if(this.archivedSignature) this.rebuildArchives(JSON.parse(this.archivedSignature));
  }
  private rebuildArchives(archived:readonly string[]) {
    const excluded=new Set<string>(),queue=[...archived];
    while(queue.length){const id=queue.pop()!;if(excluded.has(id))continue;excluded.add(id);for(const child of this.children.get(id)??[])queue.push(child);}
    this.excluded=excluded;
    this.visible=archived.length ? this.ordered.filter(entry=>!excluded.has(entry.id)) : this.ordered;
    this.archivedSignature=archived.length ? JSON.stringify([...archived].sort()) : '';
  }
  private useArchives(archived:readonly string[]) {
    const signature=archived.length ? JSON.stringify([...archived].sort()) : '';
    if(signature!==this.archivedSignature)this.rebuildArchives(archived);
  }
  page(archived:readonly string[], after?:{key:string;value:number}, limit=100) {
    this.useArchives(archived);
    let lo=0,hi=this.visible.length;
    if(after){while(lo<hi){const mid=(lo+hi)>>>1;if(compare(this.visible[mid]!,{id:after.key,at:after.value,eligible:true})<0)lo=mid+1;else hi=mid;}}
    else lo=this.visible.length;
    const entries=this.visible.slice(Math.max(0,lo-limit),lo).reverse();
    const last=entries.at(-1);
    return {ids:entries.map(entry=>entry.id),hasMore:lo>entries.length,...(last?{last:{key:last.id,value:last.at}}:{})};
  }
  contains(id:string,archived:readonly string[]) {this.useArchives(archived);return !!this.entries.get(id)?.eligible && !this.excluded.has(id);}
  noteCount(noteId:string){return this.noteCounts.get(noteId)??0;}
  unreadSessionIds(){return [...this.unreadReplies];}
  hasUnread(id:string){return this.unreadReplies.has(id);}
  search(query:string,noteIds:readonly string[],archived:readonly string[],boundaries:{today:number;yesterday:number;week:number},waiting:readonly string[],running:readonly string[],after?:{key:string;value:number},limit=100){
    this.useArchives(archived);
    const tokens=[...grams(query,Math.min(3,query.length))].map(term=>this.terms.get(term)??new Set<string>()).sort((a,b)=>a.size-b.size);
    const candidates=new Set<string>();
    if(tokens.length)for(const id of tokens[0]!)if(tokens.every(ids=>ids.has(id)) && this.entries.get(id)?.text?.some(text=>text.includes(query)))candidates.add(id);
    for(const noteId of noteIds)for(const id of this.noteMembers.get(noteId)??[])candidates.add(id);
    const entries=[...candidates].filter(id=>!this.excluded.has(id)).map(id=>this.entries.get(id)!).sort((a,b)=>-compare(a,b));
    const wait=new Set(waiting),run=new Set(running);
    const counts={total:entries.length,waiting:0,running:0,today:0,yesterday:0,week:0,earlier:0};
    for(const entry of entries){const bucket=wait.has(entry.id)?'waiting':run.has(entry.id)?'running':entry.at>=boundaries.today?'today':entry.at>=boundaries.yesterday?'yesterday':entry.at>=boundaries.week?'week':'earlier';counts[bucket]++;}
    const remaining=after?entries.filter(entry=>compare(entry,{id:after.key,at:after.value,eligible:true})<0):entries;
    const page=remaining.slice(0,limit),last=page.at(-1);
    return {ids:page.map(entry=>entry.id),counts,hasMore:remaining.length>page.length,...(last?{last:{key:last.id,value:last.at}}:{})};
  }
  counts(boundaries:{today:number;yesterday:number;week:number}, archived:readonly string[], waiting:readonly string[], running:readonly string[]) {
    this.useArchives(archived);
    const before=(at:number)=>{let lo=0,hi=this.visible.length;while(lo<hi){const mid=(lo+hi)>>>1;if(this.visible[mid]!.at<at)lo=mid+1;else hi=mid;}return lo;};
    const {today,yesterday,week}=boundaries;
    const result={total:this.visible.length,waiting:0,running:0,today:this.visible.length-before(today),
      yesterday:before(today)-before(yesterday),week:before(yesterday)-before(week),earlier:before(week)};
    const bucket=(entry:Entry):Bucket=>entry.at>=today?'today':entry.at>=yesterday?'yesterday':entry.at>=week?'week':'earlier';
    const selected=new Set<string>();
    for(const [name,ids] of [['waiting',waiting],['running',running]] as const)for(const id of ids){
      if(selected.has(id)||this.excluded.has(id))continue;
      const entry=this.entries.get(id);if(!entry?.eligible)continue;
      selected.add(id);result[bucket(entry)]--;result[name]++;
    }
    return result;
  }
}

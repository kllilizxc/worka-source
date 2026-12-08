import { createHash } from 'node:crypto';
import { mapDesktopMembers } from './desktop-member-queue';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { HttpError } from './http/status-error';
import { noteSourceManifest } from './published-note-source';
import type { DesktopTemplate, DesktopTemplateCapabilities } from './desktop-template';
import { highestReleaseTag, parseRepository } from './git-source';
import type { RepositoryCheckout } from './github-repository';
import { PUBLICATION_SOURCE_FILE, readNotePublication, type NotePublication } from './note-publication';
import { isGitAttributes, publicationGitAttributes } from './publication-transport';
import { completePublicationSource } from './publication-source-files';
import { PREBUILT, preparePublishedNote, readPublishedArtifact } from './runtime/published-artifact';
import { sourceFingerprint } from './updates/source-tree';
import { publicationHash } from './published-note-source';
import { recordPublicationSource, resolvePublicationSource } from './updates/publication-source';

type Source = NonNullable<DesktopTemplate['notes'][number]['source']>;
export type MemberMode = 'latest' | 'fixed' | 'embed';
export interface PublicationMember {
  noteId: string; name: string; state: 'published' | 'edited' | 'unpublished'; version?: string;
}
export interface MemberRelease extends PublicationMember { source?: Source; fixed?: boolean; defaultSource?: Source }
export interface Difference { path:string; change:'added'|'removed'|'changed' }
const versionTag = (ref?:string) => ref ? highestReleaseTag([ref],true) : undefined;

/** Compare reusable source and runnable output; local note state, credentials and source receipts stay outside both. */
async function differences(author: string, active: string, remote: string, stage: string): Promise<Difference[]> {
  const published = await readNotePublication(remote);
  const remoteArtifact = await readPublishedArtifact(remote);
  const normalized = (definition: NotePublication) => {
    const {version, name, forkedFrom, files, ...body} = definition;
    return body;
  };
  const changes = new Map<string,Difference['change']>();
  const sourceFiles = (d:NotePublication) => new Set(d.files.filter(path => !path.startsWith(PREBUILT)));
  async function compare(left:string, definition:NotePublication, right:string, baseline:NotePublication) {
    if (!isDeepStrictEqual(normalized(definition),normalized(baseline))) changes.set('worka-note.json','changed');
    const ours = sourceFiles(definition), theirs = sourceFiles(baseline);
    for (const file of new Set([...ours,...theirs])) {
      const a = ours.has(file) ? await readFile(resolve(left,file)) : undefined;
      const b = theirs.has(file) ? await readFile(resolve(right,file)) : undefined;
      if (isGitAttributes(file) && publicationGitAttributes(a).equals(publicationGitAttributes(b))) continue;
      if (!a || !b) { changes.set(file,a ? 'added' : 'removed'); continue; }
      if (a.equals(b)) continue;
      if (file === 'package.json' && isDeepStrictEqual(noteSourceManifest(JSON.parse(a.toString())),noteSourceManifest(JSON.parse(b.toString())))) continue;
      changes.set(file,'changed');
    }
  }
  // Freeze the active package exactly as the publisher does (including generated locks and the hash manifest).
  const activeDefinition = await readNotePublication(active);
  await preparePublishedNote(active,stage,{...activeDefinition,name:published.name,version:published.version,forkedFrom:published.forkedFrom});
  const frozen = await readNotePublication(stage);
  await compare(stage,frozen,remote,published);
  const {sourceHash:_a, files:af, ...a} = await readPublishedArtifact(stage);
  const {sourceHash:_b, files:bf, ...b} = remoteArtifact;
  if (!isDeepStrictEqual(a,b)) changes.set(PREBUILT+'manifest.json','changed');
  for (const file of new Set([...Object.keys(af),...Object.keys(bf)]))
    if (af[file] !== bf[file]) changes.set(PREBUILT+file, !(file in af) ? 'removed' : !(file in bf) ? 'added' : 'changed');
  // An unactivated draft may have changed since the last build. Generated dependencies exist only in distribution.
  const draft = await completePublicationSource(author, await readNotePublication(author));
  const source = await completePublicationSource(active, activeDefinition);
  await compare(author,draft,active,source);
  return [...changes].sort(([a],[b])=>a.localeCompare(b)).map(([path,change])=>({path,change}));
}
async function comparisonStamp(target: {repository:string; path:string; ref?:string; commit?:string}, author:string, active:string) {
  // A stamp is only an optimization. A directory that cannot be fingerprinted still gets a real comparison.
  try {
    const activeHash = await sourceFingerprint(active,true);
    const authorHash = author === active ? activeHash : await sourceFingerprint(author);
    return JSON.stringify([target,author,authorHash,active,activeHash]);
  } catch { return undefined; }
}

export class DesktopMemberReleases {
  // A form review is consumed once. Only successful comparisons from a recent review can be reused.
  private review?: {desktopId:string; expires:number; matches:Map<string,string>};

  constructor(private app: DesktopTemplateCapabilities, private checkout: RepositoryCheckout) {}

  private async inspect(noteId:string, target:{repository:string;path:string;ref?:string;commit?:string}, signal?:AbortSignal, link = false, allowUntagged = false) {
    const parsed = parseRepository(target.repository);
    if (parsed.tree.length) throw Error('请分别指定仓库地址和便笺目录');
    const temp = await mkdtemp(resolve(tmpdir(),'worka-release-match-'));
    try {
      const downloaded = await this.checkout(parsed.repository,resolve(temp,'upstream'),target.ref,signal,undefined,target.path);
      const tag = versionTag(downloaded.source.ref);
      const wrongTag = link && target.ref && (tag !== target.ref || !downloaded.source.pinned);
      if (wrongTag || (!tag && !allowUntagged) || (target.commit && downloaded.source.commit !== target.commit)) throw new HttpError(409,'便笺发布标签不存在或已移动','release-conflict');
      const note = await this.app.core.getNote(noteId);
      const author = note?.value.codePath, active = note?.value.activeDirectory;
      if (!note || typeof author !== 'string' || typeof active !== 'string') throw Error('请先激活便笺');
      const before = link ? await sourceFingerprint(author) : undefined;
      const mismatch = await differences(author,active,downloaded.root,resolve(temp,'local'));
      signal?.throwIfAborted();
      if (link && tag && !mismatch.length) {
        const current = await this.app.core.getNote(noteId);
        if (current?.value.activeDirectory !== active || current.value.codePath !== author || await sourceFingerprint(author) !== before) throw Error('比较期间便笺版本已变化，请重试');
        const origin = {repository:parsed.repository, template:target.path, ref:tag, commit:downloaded.source.commit,pinned:false,trackTags:true as const};
        const previous = await readFile(resolve(author,PUBLICATION_SOURCE_FILE)).catch(e=>{if(e.code!=='ENOENT')throw e;return undefined;});
        await recordPublicationSource(author,origin);
        if (active !== author) try { await recordPublicationSource(active,origin); }
        catch (error) {
          if (previous) await writeFile(resolve(author,PUBLICATION_SOURCE_FILE),previous);
          else await rm(resolve(author,PUBLICATION_SOURCE_FILE),{force:true});
          throw error;
        }
        const sourceHash = await publicationHash(active).catch(() => undefined);
        await this.app.core.updateNote(noteId, { installedSource: { ...origin, schemaVersion: 2, kind: 'note-publication', ...(sourceHash ? { sourceHash } : {}) } });
        this.app.core.dependencies.source('updates');
      }
      return {linked:link && !mismatch.length, differences:mismatch, repository:parsed.repository,path:target.path, ref:tag,commit:downloaded.source.commit};
    } finally { await rm(temp,{recursive:true,force:true}); }
  }

  async link(noteId:string, repository:string, path = '.', signal?:AbortSignal, ref?:string) {
    if (ref !== undefined && !versionTag(ref)) throw new HttpError(400,'请指定完整的发行标签，例如 v1.2.0','invalid-request');
    return this.app.withNoteMaintenance(noteId,()=>this.inspect(noteId,{repository,path,ref},signal,true));
  }
  async members(desktopId:string, signal = new AbortController().signal, modes?:Record<string,MemberMode>):Promise<MemberRelease[]> {
    const rows = (await this.app.core.listNotes({desktopId})).filter(n=>!n.value.archived && !!n.value.codeVersion && !n.value.canvasHidden);
    const desktop = await this.app.desktops.get(desktopId);
    const previous = modes && this.review?.desktopId === desktopId && this.review.expires > Date.now() ? this.review.matches : undefined;
    this.review = undefined;
    const reviewed = modes ? undefined : new Map<string,string>();
    const ids = new Set(rows.map(row=>row.key));
    for (const id of Object.keys(modes ?? {})) if (!ids.has(id)) throw Error('发布选择含有不属于桌面的便笺');
    const result = await mapDesktopMembers(rows.filter(row=>modes?.[row.key] !== 'embed'),signal,async (row,memberSignal) => {
      const {key:noteId,value} = row, base = {noteId,name:value.name};
      const key = createHash('sha256').update('note:'+noteId).digest('hex').slice(0,16);
      const mine = (await this.app.core.readRecord<{repository:string;version?:string;commit?:string}>('records','market:publication-target:'+key))?.value;
      const receipt = !mine && typeof value.activeDirectory === 'string' ? await resolvePublicationSource(value) : undefined;
      const original = value.publicationTemplate as DesktopTemplate['notes'][number] | undefined;
      const embedded = !!original && !original.source?.repository && receipt?.repository === desktop.source?.repository
        && receipt?.template === [desktop.source?.path,original.source?.path].filter(part=>part && part!=='.').join('/');
      const tag = mine?.version ? versionTag('v'+mine.version) : versionTag(receipt?.ref);
      const source = mine ? {repository:mine.repository,path:'.'} : receipt && !embedded ? {repository:receipt.repository,path:receipt.template} : undefined;
      const existingRef = !mine && original?.source?.repository && receipt ? original.source : undefined;
      if (!source || !tag && !existingRef) return {...base,state:'unpublished' as const};
      const release = {...source,...(tag ? {ref:tag} : {})};
      try {
        const target = {...release,ref:tag ?? receipt?.commit,commit:mine?.commit ?? receipt?.commit};
        // Directory identity alone misses edits made through the filesystem or an unactivated draft.
        const stamp = target.commit && (reviewed || previous?.has(noteId)) && typeof value.codePath === 'string' && typeof value.activeDirectory === 'string'
          ? await comparisonStamp(target,value.codePath,value.activeDirectory) : undefined;
        const unchanged = stamp !== undefined && previous?.get(noteId) === stamp;
        if (unchanged || !(await this.inspect(noteId,target,memberSignal,false,!!existingRef)).differences.length) {
          if (stamp) reviewed?.set(noteId,stamp);
          return {...base,state:'published' as const,source:release,version:tag?.slice(1),fixed:!!tag && !!original?.source?.ref,...(!tag && existingRef ? {defaultSource:existingRef} : {})};
        }
      } catch { memberSignal.throwIfAborted(); /* An unverified release cannot supply a reference. */ }
      return {...base,state:'edited' as const,version:tag?.slice(1)};
    });
    if (reviewed) this.review = {desktopId,expires:Date.now()+5*60_000,matches:reviewed};
    return result;
  }
}

import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { recordCollection } from './core/record-collection';
import type { CoreStore } from './core/store';
import { RevisionConflictError } from './core/store';
import type { SkillConnectionBinding } from './skill-connection-bindings';
import type { SkillConnectionRecord } from './skill-connection-model';
import type { RecordCommitWrite } from './core/types';
import type { NoteLink, NoteLinkTarget } from '@dsh-workbench/runtime';
import type { ConnectionRecordLinkDeclaration } from '@dsh-workbench/runtime/connection';

const PROJECTION_PREFIX = 'worka:record-links:v2:';
const MAX_ID_LENGTH = 256;
const MAX_RECORD_ID_LENGTH = 512;
const MAX_LABEL_LENGTH = 160;

interface LinkOwner { connectionId: string; label: string }
interface OwnedLink { id: string; target: NoteLinkTarget; owners: LinkOwner[] }
interface ProjectionRow { sourceNoteId: string; sourceRecordId: string; links: OwnedLink[] }

export class RecordLinkProjectionConflictError extends Error {
  constructor() { super('记录关联投影在激活期间发生变化，请重试'); this.name = 'RecordLinkProjectionConflictError'; }
}

export function isRecordLinkProjectionConflict(error: unknown): boolean {
  return error instanceof RecordLinkProjectionConflictError || error instanceof RevisionConflictError
    && error.table === 'records' && error.key.startsWith(PROJECTION_PREFIX);
}

function identity(value: unknown, field: string, maxLength = MAX_ID_LENGTH): string {
  if (typeof value !== 'string' || !value.trim() || value.length > maxLength || value.includes('\0'))
    throw new TypeError(`${field} must be a nonempty string of at most ${maxLength} characters`);
  try { encodeURIComponent(value); } catch { throw new TypeError('Record link identifiers must be valid Unicode strings'); }
  return value;
}

function encode(value: string) { return encodeURIComponent(value); }
function sourceKey(noteId: string, recordId: string) { return `${encode(noteId)}/${encode(recordId)}`; }
function linkIdentity(target: Pick<NoteLinkTarget, 'noteId' | 'recordId'>) { return JSON.stringify([target.noteId, target.recordId]); }
function linkId(noteId: string, sourceRecordId: string, target: NoteLinkTarget) {
  const digest = createHash('sha256').update(JSON.stringify([noteId, sourceRecordId, target.noteId, target.recordId])).digest('hex');
  return `link_${digest}`;
}

function validateDeclaration(declaration: ConnectionRecordLinkDeclaration) {
  if (!declaration || typeof declaration !== 'object') throw new TypeError('Record link declaration must be an object');
  const sourceNoteId = identity(declaration.source?.noteId, 'source.noteId');
  const sourceRecordId = identity(declaration.source?.recordId, 'source.recordId', MAX_RECORD_ID_LENGTH);
  const targetNoteId = identity(declaration.target?.noteId, 'target.noteId');
  const targetRecordId = identity(declaration.target?.recordId, 'target.recordId', MAX_RECORD_ID_LENGTH);
  const label = typeof declaration.label === 'string' && declaration.label.trim() ? declaration.label.trim() : targetRecordId;
  if (label.length > MAX_LABEL_LENGTH || label.includes('\0')) throw new TypeError(`label must be at most ${MAX_LABEL_LENGTH} characters`);
  if (sourceNoteId === targetNoteId && sourceRecordId === targetRecordId) throw new TypeError('A record cannot link to itself');
  return { source: { noteId: sourceNoteId, recordId: sourceRecordId }, target: { noteId: targetNoteId, recordId: targetRecordId }, label };
}

type TargetAccumulator = Map<string, { id: string; target: NoteLinkTarget; navigationLabel?: string; owners: Map<string, string> }>;

function formatTargetLinks(byTarget: TargetAccumulator): NoteLink[] {
  return [...byTarget.values()].map(item => {
    const sources = [...item.owners.keys()].sort();
    return {
      id: item.id,
      label: item.navigationLabel ?? (sources.length ? item.owners.get(sources[0]!)! : item.target.recordId),
      target: { noteId: item.target.noteId, recordId: item.target.recordId },
      ...(sources.length ? { sourceConnectionIds: sources } : {}),
    };
  }).sort((a, b) => a.id.localeCompare(b.id));
}

/** Current links project structured connection declarations and direct reciprocal object bindings. */
export class NoteLinks {
  private readonly projection;

  constructor(private readonly core: CoreStore) {
    this.projection = recordCollection(core, { owner: 'worka', collection: 'record-links-v2', storagePrefix: PROJECTION_PREFIX });
  }

  async list(noteIdInput: string, sourceRecordIdInput: string): Promise<NoteLink[]> {
    const noteId = identity(noteIdInput, 'noteId');
    const sourceRecordId = identity(sourceRecordIdInput, 'sourceRecordId', MAX_RECORD_ID_LENGTH);
    const key = sourceKey(noteId, sourceRecordId);
    const projected = await this.projection.read<ProjectionRow>(key);
    const byTarget: TargetAccumulator = new Map();
    for (const link of projected?.value.links ?? []) {
      if (!link?.target || typeof link.target.noteId !== 'string' || typeof link.target.recordId !== 'string') continue;
      const id = linkIdentity(link.target);
      const item = byTarget.get(id) ?? { id: link.id || linkId(noteId, sourceRecordId, link.target), target: link.target, owners: new Map<string, string>() };
      for (const owner of link.owners ?? []) if (owner && typeof owner.connectionId === 'string' && typeof owner.label === 'string')
        item.owners.set(owner.connectionId, owner.label);
      byTarget.set(id, item);
    }
    // Bindings provide direct reciprocal navigation only. Following a peer would
    // merge unrelated records through shared tasks; declarations express any
    // additional intended links. These addresses never grant callable interfaces.
    const sourceNote = await this.core.getNote(noteId);
    for (const side of ['source', 'target'] as const) {
      for await (const row of this.core.scanRecords<SkillConnectionBinding>('records', {
        prefix: 'skill-binding:', filters: [{field:'schemaVersion',value:1},
          {field:`${side}.noteId`,value:noteId},{field:`${side}.objectId`,value:sourceRecordId}],
      })) {
        const binding = row.value;
        const relation = await this.core.readRecord<SkillConnectionRecord>('connections',binding.connectionId);
        const peer = binding[side === 'source' ? 'target' : 'source'];
        if (!relation || relation.value.schemaVersion !== 2 || relation.value.archived
          || !relation.value.nodeIds.includes(noteId) || !relation.value.nodeIds.includes(peer.noteId)) continue;
        const targetNote = await this.core.getNote(peer.noteId);
        if (!sourceNote || sourceNote.value.archived || !targetNote || targetNote.value.archived
          || targetNote.value.desktopId !== sourceNote.value.desktopId) continue;
        const target = {noteId:peer.noteId,recordId:peer.objectId};
        const id = linkIdentity(target);
        if (peer.noteId === noteId && peer.objectId === sourceRecordId) continue;
        if (!byTarget.has(id)) byTarget.set(id, {id:linkId(noteId,sourceRecordId,target),target,
          navigationLabel:`${targetNote.value.name} · ${peer.objectId}`,owners:new Map()});
      }
    }
    return formatTargetLinks(byTarget);
  }

  /** Project all non-empty record link lists for one source note in a single pass. */
  async listForNote(noteIdInput: string): Promise<Record<string, NoteLink[]>> {
    const noteId = identity(noteIdInput, 'noteId');
    const prefix = `${PROJECTION_PREFIX}${encode(noteId)}/`;
    const byRecord = new Map<string, TargetAccumulator>();
    const targetsFor = (sourceRecordId: string) => {
      let targets = byRecord.get(sourceRecordId);
      if (!targets) byRecord.set(sourceRecordId, targets = new Map());
      return targets;
    };
    for await (const row of this.core.scanRecords<ProjectionRow>('records', { prefix })) {
      const sourceRecordId = row.value?.sourceRecordId;
      if (row.value?.sourceNoteId !== noteId || typeof sourceRecordId !== 'string' || !sourceRecordId) continue;
      const byTarget = targetsFor(sourceRecordId);
      for (const link of row.value.links ?? []) {
        if (!link?.target || typeof link.target.noteId !== 'string' || typeof link.target.recordId !== 'string') continue;
        const id = linkIdentity(link.target);
        const item = byTarget.get(id) ?? { id: link.id || linkId(noteId, sourceRecordId, link.target), target: link.target, owners: new Map<string, string>() };
        for (const owner of link.owners ?? []) if (owner && typeof owner.connectionId === 'string' && typeof owner.label === 'string')
          item.owners.set(owner.connectionId, owner.label);
        byTarget.set(id, item);
      }
    }
    const sourceNote = await this.core.getNote(noteId);
    if (sourceNote && !sourceNote.value.archived) {
      const relations = new Map<string, Awaited<ReturnType<typeof this.core.readRecord<SkillConnectionRecord>>>>();
      const notes = new Map<string, Awaited<ReturnType<typeof this.core.getNote>>>([[noteId, sourceNote]]);
      for (const side of ['source', 'target'] as const) {
        for await (const row of this.core.scanRecords<SkillConnectionBinding>('records', {
          prefix: 'skill-binding:', filters: [{ field: 'schemaVersion', value: 1 }, { field: `${side}.noteId`, value: noteId }],
        })) {
          const binding = row.value;
          const own = binding[side];
          const peer = binding[side === 'source' ? 'target' : 'source'];
          if (!own?.objectId || !peer?.noteId || !peer?.objectId) continue;
          if (peer.noteId === noteId && peer.objectId === own.objectId) continue;
          if (!relations.has(binding.connectionId)) relations.set(binding.connectionId, await this.core.readRecord<SkillConnectionRecord>('connections', binding.connectionId));
          const relation = relations.get(binding.connectionId);
          if (!relation || relation.value.schemaVersion !== 2 || relation.value.archived
            || !relation.value.nodeIds.includes(noteId) || !relation.value.nodeIds.includes(peer.noteId)) continue;
          if (!notes.has(peer.noteId)) notes.set(peer.noteId, await this.core.getNote(peer.noteId));
          const targetNote = notes.get(peer.noteId);
          if (!targetNote || targetNote.value.archived || targetNote.value.desktopId !== sourceNote.value.desktopId) continue;
          const byTarget = targetsFor(own.objectId);
          const target = { noteId: peer.noteId, recordId: peer.objectId };
          const id = linkIdentity(target);
          if (!byTarget.has(id)) byTarget.set(id, { id: linkId(noteId, own.objectId, target), target,
            navigationLabel: `${targetNote.value.name} · ${peer.objectId}`, owners: new Map() });
        }
      }
    }
    const result: Record<string, NoteLink[]> = {};
    for (const [sourceRecordId, byTarget] of [...byRecord.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      const links = formatTargetLinks(byTarget);
      if (links.length) result[sourceRecordId] = links;
    }
    return result;
  }

  /** Build atomic writes and a complete-prefix concurrency check for one declaration snapshot. */
  async replacementPlan(connectionIdInput: string, declarations: readonly ConnectionRecordLinkDeclaration[]) {
    const connectionId = identity(connectionIdInput, 'connectionId');
    const current = new Map<string, { row: ProjectionRow; revision: string }>();
    for await (const row of this.core.scanRecords<ProjectionRow>('records', { prefix: PROJECTION_PREFIX }))
      current.set(row.key.slice(PROJECTION_PREFIX.length), { row: row.value, revision: row.revision });

    const next = new Map<string, ProjectionRow>();
    for (const [key, saved] of current) {
      const links = saved.row.links.map(link => ({ ...link, owners: (link.owners ?? []).filter(owner => owner.connectionId !== connectionId) }))
        .filter(link => link.owners.length > 0);
      if (links.length) next.set(key, { ...saved.row, links });
    }

    const seen = new Set<string>();
    for (const raw of declarations) {
      const declaration = validateDeclaration(raw);
      const { source, target, label } = declaration;
      const memberKey = sourceKey(source.noteId, source.recordId);
      const targetKey = linkIdentity(target);
      const duplicateKey = JSON.stringify([memberKey, targetKey]);
      if (seen.has(duplicateKey)) continue;
      seen.add(duplicateKey);
      const before = next.get(memberKey) ?? { sourceNoteId: source.noteId, sourceRecordId: source.recordId, links: [] };
      const existing = before.links.find(link => linkIdentity(link.target) === targetKey);
      const owners = new Map((existing?.owners ?? []).map(owner => [owner.connectionId, owner.label]));
      owners.set(connectionId, label);
      const link: OwnedLink = {
        id: existing?.id ?? linkId(source.noteId, source.recordId, target),
        target,
        owners: [...owners].sort(([a], [b]) => a.localeCompare(b)).map(([ownerId, ownerLabel]) => ({ connectionId: ownerId, label: ownerLabel })),
      };
      next.set(memberKey, { ...before, links: [...before.links.filter(item => linkIdentity(item.target) !== targetKey), link].sort((a, b) => a.id.localeCompare(b.id)) });
    }

    const writes: RecordCommitWrite[] = [];
    const allKeys = new Set([...current.keys(), ...next.keys()]);
    for (const key of allKeys) {
      const old = current.get(key), value = next.get(key);
      if (old && value && isDeepStrictEqual(old.row, value) || !old && !value) continue;
      const storageKey = `${PROJECTION_PREFIX}${key}`;
      writes.push(old && !value
        ? { table: 'records', key: storageKey, expectedRevision: old.revision, delete: true }
        : { table: 'records', key: storageKey, expectedRevision: old?.revision ?? null, value: value as unknown as RecordCommitWrite['value'] });
    }
    return {
      writes,
      verify: async () => {
        const actual = new Map<string, string>();
        for await (const row of this.core.scanRecords<ProjectionRow>('records', { prefix: PROJECTION_PREFIX }))
          actual.set(row.key.slice(PROJECTION_PREFIX.length), row.revision);
        if (actual.size !== current.size || [...current].some(([key, value]) => actual.get(key) !== value.revision))
          throw new RecordLinkProjectionConflictError();
      },
    };
  }

  /** Remove only one connection's ownership, preserving every other source. */
  removeOwnerPlan(connectionId: string) { return this.replacementPlan(connectionId, []); }

  subscribe(noteIdInput: string, sourceRecordIdInput: string, listener: () => void | Promise<void>) {
    const noteId = identity(noteIdInput, 'noteId');
    const sourceRecordId = identity(sourceRecordIdInput, 'sourceRecordId', MAX_RECORD_ID_LENGTH);
    const suffix = sourceKey(noteId, sourceRecordId);
    const key = `${PROJECTION_PREFIX}${suffix}`;
    return this.core.subscribe(event => {
      if (event.changes.some(change => change.table === 'notes' || change.table === 'connections' || change.key === key || change.key.startsWith('skill-binding:'))) return listener();
    });
  }

  subscribeNote(noteIdInput: string, listener: () => void | Promise<void>) {
    const noteId = identity(noteIdInput, 'noteId');
    const prefix = `${PROJECTION_PREFIX}${encode(noteId)}/`;
    return this.core.subscribe(event => {
      if (event.changes.some(change => change.table === 'notes' || change.table === 'connections' || change.key.startsWith(prefix) || change.key.startsWith('skill-binding:'))) return listener();
    });
  }

}

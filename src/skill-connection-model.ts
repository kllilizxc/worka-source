import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { NoteCapabilities, NoteCapability, NoteDescription } from '@dsh-workbench/runtime/internal';
import { HttpError } from './http/status-error';
import type { CoreStore } from './core/store';
import type { RecordCommitOptions, RecordCommitWrite } from './core/types';
import { isRecordLinkProjectionConflict } from './note-links';
import { normalizeConnectionRecordLinks, type ConnectionRecordLinkDeclaration } from '../sdk/runtime/src/connection';

/** All predicates for the same event must match a scalar in its published payload. */
type FilterScalar = string | number | boolean | null;
export type SkillConnectionEventFilter = { event: string; pointer: string } & ({ equals: FilterScalar; notEquals?: never } | { notEquals: FilterScalar; equals?: never });
export function validEventFilters(filters: unknown, events: readonly string[]): filters is SkillConnectionEventFilter[] {
  return Array.isArray(filters) && filters.length <= 32 && filters.every(filter => {
    if (!filter || typeof filter !== 'object' || Array.isArray(filter)) return false;
    const f = filter as Record<string, unknown>;
    const value = Object.hasOwn(f, 'equals') ? f.equals : f.notEquals;
    return Object.hasOwn(f, 'equals') !== Object.hasOwn(f, 'notEquals')
      && Object.keys(f).every(key => ['event', 'pointer', 'equals', 'notEquals'].includes(key)) && typeof f.event === 'string' && events.includes(f.event)
      && typeof f.pointer === 'string' && f.pointer.length <= 256 && /^\/(?:[^~/]|~[01]|\/)+$/.test(f.pointer)
      && (value === null || typeof value === 'string' && value.length <= 1024 || typeof value === 'boolean' || typeof value === 'number' && Number.isFinite(value));
  });
}

/** Event routing configuration, independent of the public query/action boundary. */
export interface SkillConnectionSubscription {
  noteId: string;
  joinedAt: number;
  events: string[];
  boundEvents?: string[];
  filters?: SkillConnectionEventFilter[];
  eventJoinedAt?: Record<string, number>;
}
export interface SkillConnectionEventSelection {
  noteId: string;
  events: string[];
  boundEvents?: string[];
  filters?: SkillConnectionEventFilter[];
}
export interface SkillConnectionRecord {
  schemaVersion: 2;
  id: string;
  desktopId?: string;
  name: string;
  goal: string;
  /** Creation request, retained as language evidence for automatic runs. */
  languageContext?: string;
  constraints: string[];
  nodeIds: string[];
  subscriptions: SkillConnectionSubscription[];
  /** Host-created default intake. Automatic running is not outbound authority. */
  defaultFollowUp?: true;
  /** Removing a default source is an explicit exclusion, retained on its owner. */
  excludedSourceIds?: string[];
  /** Structured declarations are authoritative; omission means no declared links. */
  links?: ConnectionRecordLinkDeclaration[];
  enabled: boolean;
  archived: boolean;
  startedAt?: number;
  startedRevision?: string;
  createdAt: number;
  updatedAt: number;
}
export type SkillConnectionSummary = Pick<SkillConnectionRecord, 'id' | 'name' | 'nodeIds' | 'enabled'>;
export interface SkillConnectionView extends SkillConnectionRecord {
  revision: string;
  nodes: Array<{ noteId: string; name: string; codeVersion: string | null; available: NoteCapabilities; unavailable?: string }>;
}
export interface SkillConnectionChange {
  addNodeIds?: string[];
  removeNodeIds?: string[];
  /** Replace the named nodes' event subscriptions; omitted nodes keep their subscriptions. */
  subscriptions?: SkillConnectionEventSelection[];
  name?: string;
  goal?: string;
  constraints?: string[];
  enabled?: boolean;
  links?: ConnectionRecordLinkDeclaration[];
}
/** These options are host-only; public connection inputs do not accept them. */
export interface SkillConnectionCreateOptions {
  allowUnactivated?: boolean;
  defaultFollowUp?: true;
  /** Import preserves an empty/paused default and its excluded sources. */
  desktopId?: string;
  enabled?: boolean;
  excludedSourceIds?: string[];
}
export interface SkillConnectionUpdateOptions { allowUnactivated?: boolean; defaultFollowUpSync?: true }
let lastEventTime = 0;
/** Shared epoch clock from one wall-clock source so subscription boundaries retain intra-millisecond ordering. */
export function eventClock(now: () => number = Date.now): number {
  const wall = now();
  lastEventTime = wall > lastEventTime || wall < Math.floor(lastEventTime) ? wall : lastEventTime + 1 / 1024;
  return lastEventTime;
}
const kinds = ['queries', 'actions', 'events'] as const;
type Kind = typeof kinds[number];
const emptyCapabilities = (): NoteCapabilities => ({ queries: [], actions: [], events: [] });
const required = (value: string, label: string) => {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${label} 不能为空`);
  return value.trim();
};
export class SkillConnectionRegistry {
  constructor(
    private readonly core: CoreStore,
    private readonly descriptions: Pick<{ describe(noteId: string): Promise<NoteDescription> }, 'describe'>,
    private readonly noteLinks?: Pick<import('./note-links').NoteLinks, 'replacementPlan' | 'removeOwnerPlan'>,
    private readonly now: () => number = () => Date.now(),
  ) {}

  private async node(noteId: string, allowArchived = false, allowUnactivated = false) {
    const row = await this.core.getNote(noteId);
    if (!row || row.value.archived && !allowArchived || !row.value.codeVersion && !(allowUnactivated && row.value.codePath))
      throw new Error(`节点不可用：${noteId}`);
    const description = await this.descriptions.describe(noteId);
    if ((row.value.codeVersion ?? null) !== description.codeVersion) throw new Error('节点版本已变化，请重新读取接口');
    return { record: row.value, revision: row.revision, description };
  }
  private async nodes(nodeIds: readonly string[], allowUnactivated = false, minimum = 2) {
    if (nodeIds.length < minimum || new Set(nodeIds).size !== nodeIds.length) throw new Error('连线至少需要两个不同节点');
    const nodes = await Promise.all(nodeIds.map(id => this.node(id, false, allowUnactivated)));
    if (new Set(nodes.map(node => node.record.desktopId)).size > 1) throw new Error('连线节点必须属于同一桌面');
    return nodes;
  }
  private selections(nodeIds: readonly string[], selections: readonly SkillConnectionEventSelection[] = []) {
    if (!Array.isArray(selections) || selections.some(item => !item || !nodeIds.includes(item.noteId)) || new Set(selections.map(item => item.noteId)).size !== selections.length)
      throw new Error('事件订阅的节点不在连线上或重复');
    return new Map(selections.map(selection => [selection.noteId, selection]));
  }
  private subscription(noteId: string, description: NoteDescription, joinedAt: number, selection: SkillConnectionEventSelection, allowUnactivated = false): SkillConnectionSubscription {
    if (!Array.isArray(selection.events) || selection.events.some(name => typeof name !== 'string' || !name.trim()) || new Set(selection.events).size !== selection.events.length)
      throw new Error('事件订阅需要不重复的名称');
    if (!(allowUnactivated && description.codeVersion === null) && selection.events.some(name => !description.capabilities?.events.some(item => item.name === name)))
      throw new Error(`订阅事件不属于节点当前公开接口：${noteId}`);
    if (selection.boundEvents !== undefined && (!Array.isArray(selection.boundEvents) || new Set(selection.boundEvents).size !== selection.boundEvents.length || selection.boundEvents.some(name => !selection.events.includes(name))))
      throw new Error('关联对象事件必须是不重复的已订阅事件名称');
    if (selection.filters !== undefined && !validEventFilters(selection.filters, selection.events)) throw new Error('事件筛选条件无效');
    return { noteId, joinedAt, events: [...selection.events], ...(selection.filters?.length ? { filters: structuredClone(selection.filters) } : {}), ...(selection.boundEvents?.length ? { boundEvents: [...selection.boundEvents] } : {}) };
  }
  private async view(record: SkillConnectionRecord, revision: string): Promise<SkillConnectionView> {
    const nodes = await Promise.all(record.nodeIds.map(async noteId => {
      const note = await this.core.getNote(noteId);
      try {
        const { record: current, description } = await this.node(noteId);
        if (current.desktopId !== record.desktopId) throw new Error('节点不属于当前连线桌面');
        const published = description.capabilities ?? emptyCapabilities();
        const available = Object.fromEntries(kinds.map(kind => [kind, [...published[kind]].sort((a,b) => Number(a.visibility === 'private') - Number(b.visibility === 'private'))])) as unknown as NoteCapabilities;
        return { noteId, name: description.name, codeVersion: description.codeVersion, available };
      } catch (error) {
        return { noteId, name: note?.value.name ?? noteId, codeVersion: note?.value.codeVersion ?? null, available: emptyCapabilities(), unavailable: error instanceof Error ? error.message : String(error) };
      }
    }));
    return { ...record, revision, nodes };
  }
  async get(id: string): Promise<SkillConnectionView> {
    const row = await this.core.readRecord<SkillConnectionRecord>('connections', id);
    if (!row || row.value.schemaVersion !== 2) throw new Error('找不到 Skill 连线');
    return this.view(row.value, row.revision);
  }
  async declaredLinks(id: string): Promise<ConnectionRecordLinkDeclaration[]> {
    return (await this.declaredLinksForConnections([id])).get(id)!;
  }
  /** Export structured declarations only; the navigation projection is not a source. */
  async declaredLinksForConnections(ids: readonly string[]): Promise<Map<string, ConnectionRecordLinkDeclaration[]>> {
    const result = new Map<string, ConnectionRecordLinkDeclaration[]>();
    for (const id of new Set(ids)) {
      const row = await this.core.readRecord<SkillConnectionRecord>('connections', id);
      if (!row) throw new Error('找不到 Skill 连线');
      result.set(id, row.value.links ?? []);
    }
    return result;
  }
  async list(desktopId?: string): Promise<SkillConnectionView[]> {
    const rows = await this.core.listRecords<SkillConnectionRecord>('connections', { where: value => value.schemaVersion === 2 && (desktopId === undefined || value.desktopId === desktopId) });
    return Promise.all(rows.map(row => this.view(row.value, row.revision)));
  }
  async summaries(desktopId?: string): Promise<SkillConnectionSummary[]> {
    const rows = await this.core.listRecords<SkillConnectionRecord>('connections', { where: value => value.schemaVersion === 2 && !value.archived && (desktopId === undefined || value.desktopId === desktopId) });
    return rows.map(({value}) => ({id:value.id,name:value.name,nodeIds:[...value.nodeIds],enabled:value.enabled}));
  }
  /** Public interfaces on the same desktop are callable without a second method whitelist. */
  async capability(id: string, noteId: string, kind: Kind, name: string): Promise<{ capability: NoteCapability; codeVersion: string | null }> {
    const row = await this.core.readRecord<SkillConnectionRecord>('connections', id);
    if (!row || row.value.schemaVersion !== 2) throw new Error('找不到 Skill 连线');
    if (row.value.archived && kind !== 'queries') throw new Error('连线已移除');
    const node = await this.node(noteId, kind === 'queries');
    if (!row.value.desktopId || node.record.desktopId !== row.value.desktopId) throw new Error('接口不属于当前连线桌面');
    const capability = node.description.capabilities?.[kind].find(item => item.name === name);
    if (!capability) throw new Error('便笺没有此接口');
    return { capability, codeVersion: node.description.codeVersion };
  }
  /** Resolve an interface directly; the caller enforces the desktop boundary. */
  async noteCapability(noteId: string, kind: Kind, name: string): Promise<{ capability: NoteCapability; codeVersion: string | null }> {
    const node = await this.node(noteId, kind === 'queries');
    const capability = node.description.capabilities?.[kind].find(item => item.name === name);
    if (!capability) throw new Error('便笺没有此接口');
    return { capability, codeVersion: node.description.codeVersion };
  }
  async create(input: { id?: string; nodeIds: string[]; name: string; goal: string; languageContext?: string; constraints?: string[]; subscriptions?: SkillConnectionEventSelection[] }, options: SkillConnectionCreateOptions = {}): Promise<SkillConnectionView> {
    const nodes = await this.nodes(input.nodeIds, options.allowUnactivated, options.defaultFollowUp ? (options.desktopId ? 0 : 1) : 2), now = eventClock(this.now), selections = this.selections(input.nodeIds, input.subscriptions);
    const desktopId = nodes[0]?.record.desktopId ?? (options.defaultFollowUp ? options.desktopId : undefined);
    if (options.defaultFollowUp && (!desktopId || options.desktopId && options.desktopId !== desktopId)) throw new Error('默认跟进需要所属桌面');
    const subscriptions = input.nodeIds.flatMap((id, index) => {
      const selected = selections.get(id);
      if (!selected) return [];
      // Default intake can be prepared by routing the first already-committed event.
      // Only unfinished events reach routing; this does not replay acknowledged history.
      const subscription = this.subscription(id, nodes[index]!.description, options.defaultFollowUp ? 0 : now, selected, options.allowUnactivated);
      return subscription.events.length ? [subscription] : [];
    });
    const id = input.id ?? randomUUID();
    const record: SkillConnectionRecord = { schemaVersion: 2, id, desktopId, name: required(input.name, '名称'), goal: required(input.goal, '目标'), ...(input.languageContext ? {languageContext: input.languageContext} : {}), constraints: [...input.constraints ?? []].map(item => required(item, '限制')), nodeIds: [...input.nodeIds], subscriptions, enabled: !!options.defaultFollowUp && options.enabled !== false, ...(options.defaultFollowUp ? { defaultFollowUp: true as const, startedAt: 0, ...(options.excludedSourceIds?.length ? {excludedSourceIds: [...options.excludedSourceIds]} : {}) } : {}), archived: false, createdAt: now, updatedAt: now };
    await this.core.commitRecords([{ table: 'connections', key: id, value: record, expectedRevision: null }], { checks: nodes.map(node => ({ table: 'notes', key: node.record.id, expectedRevision: node.revision })) });
    return this.get(id);
  }
  private async changed(id: string, baseRevision: string, change: SkillConnectionChange, options: SkillConnectionUpdateOptions = {}) {
    const before = await this.core.readRecord<SkillConnectionRecord>('connections', id);
    if (!before || before.value.schemaVersion !== 2 || before.value.archived) throw new Error('找不到可修改的 Skill 连线');
    if (before.revision !== baseRevision) throw new Error('连线已变化，请重新读取修订号');
    const remove = new Set(change.removeNodeIds ?? []);
    if ([...remove].some(nodeId => !before.value.nodeIds.includes(nodeId))) throw new Error('要移除的节点不在连线上');
    const adds = change.addNodeIds ?? [];
    if (new Set(adds).size !== adds.length || adds.some(nodeId => before.value.nodeIds.includes(nodeId) && !remove.has(nodeId))) throw new Error('不能重复添加节点');
    const nodeIds = [...before.value.nodeIds.filter(nodeId => !remove.has(nodeId)), ...adds];
    const needsNodes = adds.length || remove.size || change.subscriptions !== undefined;
    const nodes = needsNodes ? await this.nodes(nodeIds, options.allowUnactivated, before.value.defaultFollowUp ? 0 : 2) : [];
    if (nodes.length && nodes[0]!.record.desktopId !== before.value.desktopId) throw new Error('不能把连线移到另一桌面');
    const selections = this.selections(nodeIds, change.subscriptions), preserved = new Map(before.value.subscriptions.map(item => [item.noteId, item]));
    const joinedAt = eventClock(this.now), subscriptionTime = before.value.defaultFollowUp && options.defaultFollowUpSync ? 0 : joinedAt;
    const subscriptions = nodeIds.flatMap((noteId, index) => {
      const previous = remove.has(noteId) ? undefined : preserved.get(noteId), selection = selections.get(noteId);
      if (!selection) return previous ? [previous] : [];
      const selected = this.subscription(noteId, nodes[index]!.description, previous?.joinedAt ?? subscriptionTime, selection, options.allowUnactivated);
      if (!selected.events.length) return [];
      return [{ ...selected, eventJoinedAt: Object.fromEntries(selected.events.map(name => [name, previous?.events.includes(name) ? previous.eventJoinedAt?.[name] ?? previous.joinedAt : subscriptionTime])) }];
    });
    const startedRevision = before.value.startedAt !== undefined ? before.value.startedRevision ?? before.revision : undefined;
    const next: SkillConnectionRecord = { ...before.value, name: change.name === undefined ? before.value.name : required(change.name, '名称'), goal: change.goal === undefined ? before.value.goal : required(change.goal, '目标'), constraints: change.constraints === undefined ? before.value.constraints : change.constraints.map(item => required(item, '限制')), nodeIds, subscriptions, enabled: change.enabled ?? before.value.enabled, startedAt: before.value.startedAt ?? (change.enabled ? joinedAt : undefined), ...(startedRevision ? { startedRevision } : {}), updatedAt: joinedAt };
    if (before.value.defaultFollowUp && !options.defaultFollowUpSync && (remove.size || adds.length))
      next.excludedSourceIds = [...new Set([...(before.value.excludedSourceIds ?? []), ...remove])].filter(noteId => !adds.includes(noteId));
    if (change.links !== undefined) next.links = normalizeConnectionRecordLinks(change.links);
    return { before, next, nodes };
  }
  /** Prepare the connection row before combining it with other host-owned writes. */
  prepareUpdate(id: string, baseRevision: string, change: SkillConnectionChange = {}, options: SkillConnectionUpdateOptions = {}) { return this.changed(id, baseRevision, change, options); }
  async commitUpdate(
    id: string,
    baseRevision: string,
    plan: Awaited<ReturnType<SkillConnectionRegistry['prepareUpdate']>>,
    options: { writes?: readonly RecordCommitWrite[]; checks?: NonNullable<RecordCommitOptions['checks']>; scopes?: NonNullable<RecordCommitOptions['scopes']>; verify?: RecordCommitOptions['verify']; keepConnectionRevisionIfUnchanged?: boolean } = {},
  ): Promise<SkillConnectionView> {
    const unchanged = options.keepConnectionRevisionIfUnchanged === true
      && isDeepStrictEqual({ ...plan.next, updatedAt: plan.before.value.updatedAt }, { ...plan.before.value, ...(plan.next.startedRevision ? { startedRevision: plan.next.startedRevision } : {}) });
    await this.core.commitRecords([
      ...(!unchanged ? [{ table: 'connections' as const, key: id, value: plan.next, expectedRevision: baseRevision }] : []),
      ...(options.writes ?? []),
    ], {
      checks: [
        ...(!unchanged ? [] : [{ table: 'connections', key: id, expectedRevision: baseRevision }]),
        ...plan.nodes.map(node => ({ table: 'notes', key: node.record.id, expectedRevision: node.revision })),
        ...(options.checks ?? []),
      ],
      scopes: options.scopes,
      verify: options.verify,
    });
    return this.get(id);
  }
  async update(id: string, baseRevision: string, change: SkillConnectionChange, options: SkillConnectionUpdateOptions = {}): Promise<SkillConnectionView> {
    const plan = await this.changed(id, baseRevision, change, options);
    const checks: NonNullable<RecordCommitOptions['checks']>[number][] = [];
    const membersChanged = plan.next.nodeIds.length !== plan.before.value.nodeIds.length
      || plan.next.nodeIds.some(noteId => !plan.before.value.nodeIds.includes(noteId));
    if (change.links !== undefined || membersChanged) {
      const links = plan.next.links ?? [];
      for (const noteId of new Set(links.flatMap(link => [link.source.noteId, link.target.noteId]))) {
        if (!plan.next.nodeIds.includes(noteId)) throw new Error(`记录关联端点不属于这条连线：${noteId}`);
        const note = await this.core.getNote(noteId);
        if (!note || note.value.archived || (!note.value.codeVersion && !(options.allowUnactivated && note.value.codePath)) || note.value.desktopId !== plan.next.desktopId)
          throw new Error(`记录关联目标便笺不可用：${noteId}`);
        checks.push({ table: 'notes', key: noteId, expectedRevision: note.revision });
      }
    }
    if (change.links === undefined) return this.commitUpdate(id, baseRevision, plan, { checks, keepConnectionRevisionIfUnchanged: true });
    if (!this.noteLinks) throw new Error('记录关联存储不可用');
    for (let attempt = 0; ; attempt++) {
      const projection = await this.noteLinks.replacementPlan(id, plan.next.links!);
      try {
        return await this.commitUpdate(id, baseRevision, plan, { writes: projection.writes, checks,
          scopes: [{ table: 'records', prefix: 'worka:record-links:v2:' }], verify: projection.verify,
          keepConnectionRevisionIfUnchanged: true });
      } catch (error) {
        if (!isRecordLinkProjectionConflict(error) || attempt >= 3) throw error;
      }
    }
  }
  async activate(id: string, baseRevision: string, change: SkillConnectionChange = {}): Promise<SkillConnectionView> { return this.update(id, baseRevision, { ...change, enabled: true }); }
  async archive(id: string, baseRevision: string): Promise<SkillConnectionView> {
    const row = await this.core.readRecord<SkillConnectionRecord>('connections', id);
    if (!row || row.value.schemaVersion !== 2) throw new HttpError(404, '找不到这条连线', 'connection-not-found');
    if (row.revision !== baseRevision) throw new HttpError(409, '连线已变化，请重新读取修订号', 'revision-conflict');
    const now = Date.now();
    for (let attempt = 0; ; attempt++) {
      const projection = this.noteLinks ? await this.noteLinks.removeOwnerPlan(id) : undefined;
      try {
        await this.core.commitRecords([{ table: 'connections', key: id, expectedRevision: baseRevision,
          value: { ...row.value, enabled: false, archived: true, updatedAt: now } }, ...(projection?.writes ?? [])], {
          scopes: projection ? [{ table: 'records', prefix: 'worka:record-links:v2:' }] : [],
          verify: async () => { await projection?.verify(); },
        });
        break;
      } catch (error) {
        if (!projection || !isRecordLinkProjectionConflict(error) || attempt >= 3) throw error;
      }
    }
    return this.get(id);
  }

  async restore(id: string, baseRevision: string, enabled = false): Promise<SkillConnectionView> {
    const row = await this.core.readRecord<SkillConnectionRecord>('connections', id);
    if (!row || row.value.schemaVersion !== 2) throw new HttpError(404, '找不到这条连线', 'connection-not-found');
    if (row.revision !== baseRevision) throw new HttpError(409, '连线已变化，请重新读取修订号', 'revision-conflict');
    if (!row.value.archived) return this.get(id);
    const nodes = await this.nodes(row.value.nodeIds, true, row.value.defaultFollowUp ? 0 : 2);
    const now = Date.now();
    for (let attempt = 0; ; attempt++) {
      const projection = this.noteLinks && row.value.links?.length ? await this.noteLinks.replacementPlan(id, row.value.links) : undefined;
      try {
        await this.core.commitRecords([{ table: 'connections', key: id, expectedRevision: baseRevision,
          value: { ...row.value, archived: false, enabled, updatedAt: now } }, ...(projection?.writes ?? [])], {
          checks: nodes.map(node => ({ table: 'notes', key: node.record.id, expectedRevision: node.revision })),
          scopes: projection ? [{ table: 'records', prefix: 'worka:record-links:v2:' }] : [],
          verify: async () => { await projection?.verify(); },
        });
        break;
      } catch (error) {
        if (!projection || !isRecordLinkProjectionConflict(error) || attempt >= 3) throw error;
      }
    }
    return this.get(id);
  }

  /** Roll back a not-yet-published import with its owned projections in one commit. */
  async deleteUnpublished(id: string, expectedRevision?: string) {
    const row = await this.core.readRecord<SkillConnectionRecord>('connections', id);
    if (!row || row.value.schemaVersion !== 2) return false;
    if (expectedRevision !== undefined && row.revision !== expectedRevision) throw new Error('导入连线已变化，保留其来源与关联');
    for (let attempt = 0; ; attempt++) {
      const projection = this.noteLinks ? await this.noteLinks.removeOwnerPlan(id) : undefined;
      try {
        await this.core.commitRecords([
          { table: 'connections', key: id, expectedRevision: row.revision, delete: true },
          ...(projection?.writes ?? []),
        ], {
          scopes: projection ? [{ table: 'records', prefix: 'worka:record-links:v2:' }] : [],
          verify: projection?.verify,
        });
        return true;
      } catch (error) {
        if (!projection || !isRecordLinkProjectionConflict(error) || attempt >= 3) throw error;
      }
    }
  }
}

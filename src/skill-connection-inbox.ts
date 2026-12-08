import { createHash } from 'node:crypto';
import type { CoreStore } from './core/store';
import type { RecordCommitWrite, RecordSnapshot } from './core/types';
import { RevisionConflictError } from './core/store-errors';
import { SerialLanes } from './execution/serial-lanes';
import type { QueryStamp } from './protocol';
import type { SkillConnectionRecord } from './skill-connection-model';
import { atPointer, type SkillNodeEvent } from './skill-events';
import type { SkillConnectionBinding } from './skill-connection-bindings';
import { connectionSession } from './skill-connection-session';
import type { CloudProducer } from './cloud-quiescence';

export interface SkillConnectionInboxItem {
  schemaVersion: 1;
  id: string;
  connectionId: string;
  eventId: string;
  noteId: string;
  name: string;
  objectId?: string;
  objectLabel?: string;
  objectRevision?: string;
  handoff?: import('./core/request-origin').RequestHandoffCause;
  scriptSourceTurnId?: string;
  /** Version observed by a script whose fixed Agent request must finish before review is counted. */
  scriptReviewFingerprint?: string;
  status: 'delivered' | 'pending' | 'running' | 'waiting' | 'completed' | 'failed' | 'unknown';
  /** Native admission receipt; this record never tracks Agent completion. */
  sessionId?: string;
  requestId?: string;
  messageId?: string;
  /** The first inbox in a native input fixes its bounded membership and exact prompt. */
  delivery?: { inboxIds: string[]; content: string };
  deliveredAt?: number;
  /** Host-proven terminal routing disposition; not an inferred error string. */
  usageDeliveryOutcome?: 'dropped';
  turnId?: string;
  error?: string;
  receivedAt: number;
}

const deliveryId = (connectionId: string, eventId: string) => createHash('sha256').update(JSON.stringify([connectionId, eventId])).digest('hex');
const subscriptionKey = (noteId: string, name: string) => JSON.stringify([noteId, name]);
const safeWakeAt = (ts: number) => Math.max(0, Math.min(Math.trunc(ts), Number.MAX_SAFE_INTEGER - 1));
class RoutingCatalogChanged extends Error {}
interface RoutingCatalog {
  stamp: QueryStamp;
  release: () => void;
  relations: Map<string, RecordSnapshot<SkillConnectionRecord>>;
  subscriptions: Map<string, string[]>;
  boundObjects: Set<string>;
}
export interface SkillConnectionRoutingHooks {
  /** Prepare host-owned intake before taking the routing catalog snapshot. */
  beforeRoute?(event: SkillNodeEvent): Promise<void>;
  /** An owning business record selects the destination; null retires a stale signal. */
  resolveTarget?(event: SkillNodeEvent): Promise<string | null | undefined>;
  /** Live source/owner permission checked again by native admission. */
  accepts?(event: SkillNodeEvent, connectionId: string): Promise<boolean>;
}

/** Each event owns its routing checkpoint; a successful attempt also acknowledges zero recipients. */
export class SkillConnectionInbox {
  private unsubscribe?: () => void;
  private stopRelations?: () => void;
  private catalog?: RoutingCatalog;
  private catalogLoading?: Promise<RoutingCatalog>;
  private queue: Promise<void> = Promise.resolve();
  private readonly routing = new SerialLanes();
  private paused = false;
  private activeQueueTasks = 0;
  private activeRoutes = 0;
  private readonly deferredEventKeys = new Set<string>();
  private readonly deferredRelationIds = new Set<string>();
  readonly quiescence: CloudProducer = {
    pause: () => this.pause(),
    inspect: () => this.parkSnapshot(),
    resume: () => this.resume(),
  };
  constructor(private readonly core: CoreStore, private readonly onError: (error: unknown) => void = () => {},
    private readonly hooks: SkillConnectionRoutingHooks = {}) {}

  private async currentCatalog(): Promise<RoutingCatalog> {
    if (this.catalog && this.core.dependencies.current(this.catalog.stamp)) return this.catalog;
    if (this.catalogLoading) return this.catalogLoading;
    const loading = (async () => {
      for (;;) {
        const captured = await this.core.dependencies.capture(true, async () => {
          // A paused/never-started explicit subscription still prevents default
          // intake from silently taking over the user's chosen route.
          const relations = await this.core.listRecords<SkillConnectionRecord>('connections', { where: value => value?.schemaVersion === 2 && !value.archived });
          const boundObjects = new Set<string>();
          if (relations.some(row => row.value.subscriptions.some(subscription => subscription.boundEvents?.length))) {
            for await (const row of this.core.scanRecords<SkillConnectionBinding>('records', { prefix: 'skill-binding:' })) {
              for (const ref of [row.value.source, row.value.target])
                boundObjects.add(JSON.stringify([row.value.connectionId, ref.noteId, ref.objectId]));
            }
          }
          return { relations, boundObjects };
        });
        const stamp = { epoch: captured.reactive.epoch, dependencies: captured.reactive.dependencies ?? {} };
        const release = this.core.dependencies.retain(stamp);
        if (!this.core.dependencies.current(stamp)) { release(); continue; }
        const relations = new Map(captured.data.relations.map(row => [row.key, row]));
        const subscriptions = new Map<string, string[]>();
        for (const row of captured.data.relations) for (const subscription of row.value.subscriptions) for (const name of subscription.events) {
          const key = subscriptionKey(subscription.noteId, name);
          const ids = subscriptions.get(key) ?? [];
          if (!ids.includes(row.key)) ids.push(row.key);
          subscriptions.set(key, ids);
        }
        this.catalog?.release();
        return this.catalog = { stamp, release, relations, subscriptions, boundObjects: captured.data.boundObjects };
      }
    })();
    this.catalogLoading = loading;
    try { return await loading; } finally { if (this.catalogLoading === loading) this.catalogLoading = undefined; }
  }

  private enqueueQueue(work: () => Promise<void>) {
    this.activeQueueTasks++;
    this.queue = this.queue.then(work).catch(error => { this.onError(error); }).finally(() => {
      this.activeQueueTasks--;
    });
  }

  private async routeEventKeys(keys: readonly string[]) {
    for (const key of keys) {
      const row = await this.core.readRecord<SkillNodeEvent>('records', key);
      if (row?.value.schemaVersion === 1 && !row.value.routingComplete) await this.route(row.value);
    }
  }

  private async routeRelationIds(ids: readonly string[]) {
    for (const id of ids) {
      const seen = new Set<string>();
      // Two exact indexed branches avoid an OR planner choosing a scan of all pending targets.
      for (const target of [[{ field: 'targetConnectionId', value: id }], [{ field: 'origin', value: 'user' }, { field: 'connectionId', value: id }]]) {
        for await (const row of this.core.scanRecords<SkillNodeEvent>('records', {
          prefix: 'skill-event:', filters: [{ field: 'schemaVersion', value: 1 }, { field: 'routingComplete', value: undefined }, ...target],
        })) if (!seen.has(row.key)) { seen.add(row.key); await this.route(row.value); }
      }
    }
  }

  pause(): void {
    this.paused = true;
  }

  private async canRouteNow(saved: RecordSnapshot<SkillNodeEvent>): Promise<boolean> {
    const event = saved.value;
    const owner = await this.hooks.resolveTarget?.(event);
    if (owner === null) return true;
    const target = event.targetConnectionId ?? (event.origin === 'user' ? event.connectionId : undefined) ?? owner ?? undefined;
    if (!target) return true;
    const receipt = await this.core.readRecord<SkillConnectionInboxItem>('records', `skill-inbox:${deliveryId(target, event.id)}`);
    if (receipt) return true;
    const row = await this.core.readRecord<SkillConnectionRecord>('connections', target);
    if (!row || row.value.schemaVersion !== 2 || row.value.archived) return false;
    const relation = row.value;
    if (relation.startedAt === undefined && !relation.enabled) return false;
    const owned = owner === relation.id;
    const userMessage = event.origin === 'user' && event.connectionId === relation.id && event.name === 'user.message';
    const subscription = userMessage ? undefined : relation.subscriptions.find(item => item.noteId === event.noteId && item.events.includes(event.name));
    const handoffOrigin = event.handoff?.connectionId === relation.id;
    const causeChain = handoffOrigin && event.cause?.chain.at(-1) === relation.id ? event.cause.chain.slice(0, -1) : event.cause?.chain ?? [];
    if ((!userMessage && !owned && !subscription) || (!owned && causeChain.includes(relation.id))) return false;
    if (!owned && !userMessage && event.sessionSource?.sessionId
      && event.sessionSource.sessionId === await connectionSession(this.core, relation.id)) return false;
    if (!owned && subscription?.boundEvents?.includes(event.name)) {
      if (!event.objectId) return false;
      let bound = false;
      for await (const binding of this.core.scanRecords<SkillConnectionBinding>('records', { prefix: 'skill-binding:' })) {
        if (binding.value.connectionId !== relation.id) continue;
        if ([binding.value.source, binding.value.target].some(ref => ref.noteId === event.noteId && ref.objectId === event.objectId)) {
          bound = true;
          break;
        }
      }
      if (!bound) return false;
    }
    const eventJoinedAt = subscription?.eventJoinedAt && Object.hasOwn(subscription.eventJoinedAt, event.name) ? subscription.eventJoinedAt[event.name]! : 0;
    const startedAt = Math.max(relation.startedAt ?? relation.createdAt, subscription?.joinedAt ?? 0, eventJoinedAt);
    if (!owned) {
      if (userMessage) {
        if (event.occurredAt < relation.createdAt) return false;
      } else {
        if (event.occurredAt < startedAt) return false;
        if (event.occurredAt === startedAt) {
          const eventOrder = saved.revision.match(/^(\d+)-(\d+)$/);
          const activationOrder = (relation.startedRevision ?? row.revision).match(/^(\d+)-(\d+)$/);
          if (!eventOrder || !activationOrder || eventOrder[1] !== activationOrder[1] || Number(eventOrder[2]) <= Number(activationOrder[2])) return false;
        }
      }
    }
    if (this.hooks.accepts && !await this.hooks.accepts(event, relation.id)) return false;
    return true;
  }

  async parkSnapshot(): Promise<{ idle: boolean; nextWakeAt: number | null }> {
    const hasDeferred = this.deferredEventKeys.size > 0 || this.deferredRelationIds.size > 0;
    if (this.activeQueueTasks > 0 || this.activeRoutes > 0 || this.catalogLoading !== undefined || hasDeferred) {
      return { idle: false, nextWakeAt: hasDeferred ? safeWakeAt(Date.now()) : null };
    }
    for await (const row of this.core.scanRecords<SkillNodeEvent>('records', {
      prefix: 'skill-event:', filters: [{ field: 'schemaVersion', value: 1 }, { field: 'routingComplete', value: undefined }],
    })) {
      if (await this.canRouteNow(row)) {
        if (this.paused) this.deferredEventKeys.add(row.key);
        return { idle: false, nextWakeAt: safeWakeAt(Date.now()) };
      }
    }
    return { idle: true, nextWakeAt: null };
  }

  resume(): void {
    if (!this.paused) return;
    this.paused = false;
    const eventKeys = [...this.deferredEventKeys];
    this.deferredEventKeys.clear();
    const relationIds = [...this.deferredRelationIds];
    this.deferredRelationIds.clear();
    if (eventKeys.length) this.enqueueQueue(() => this.routeEventKeys(eventKeys));
    if (relationIds.length) this.enqueueQueue(() => this.routeRelationIds(relationIds));
  }

  async start() {
    if (this.unsubscribe) return;
    this.unsubscribe = this.core.subscribe('records', event => {
      const ids = event.changes.filter(change => change.key.startsWith('skill-event:') && change.current && !(change.current.value as SkillNodeEvent).routingComplete).map(change => change.key);
      if (!ids.length) return;
      if (this.paused) {
        for (const key of ids) this.deferredEventKeys.add(key);
        return;
      }
      this.enqueueQueue(() => this.routeEventKeys(ids));
    });
    this.stopRelations = this.core.subscribe('connections', event => {
      const ids = event.changes.filter(change => {
        const relation = change.current?.value as SkillConnectionRecord | undefined;
        return relation?.schemaVersion === 2 && !relation.archived && (relation.startedAt !== undefined || relation.enabled);
      }).map(change => change.key);
      if (!ids.length) return;
      if (this.paused) {
        for (const id of ids) this.deferredRelationIds.add(id);
        return;
      }
      this.enqueueQueue(() => this.routeRelationIds(ids));
    });
    await this.reconcile();
  }

  async close() {
    this.unsubscribe?.(); this.unsubscribe = undefined;
    this.stopRelations?.(); this.stopRelations = undefined;
    this.deferredEventKeys.clear();
    this.deferredRelationIds.clear();
    await this.queue;
    await this.routing.drain();
    this.catalog?.release(); this.catalog = undefined;
  }

  /** Only unfinished events are read. */
  async reconcile() {
    for await (const row of this.core.scanRecords<SkillNodeEvent>('records', {
      prefix: 'skill-event:', filters: [{ field: 'schemaVersion', value: 1 }, { field: 'routingComplete', value: undefined }],
    })) await this.route(row.value);
    await this.queue;
  }

  route(event: SkillNodeEvent, _eventRevision?: string): Promise<SkillConnectionInboxItem[]> {
    return this.routing.coalesce(event.id, async () => {
      this.activeRoutes++;
      try { return await this.routeStored(event.id); }
      finally { this.activeRoutes--; }
    });
  }

  private async deliveries(eventId: string): Promise<SkillConnectionInboxItem[]> {
    const delivered: SkillConnectionInboxItem[] = [];
    for await (const row of this.core.scanRecords<SkillConnectionInboxItem>('records', { prefix: 'skill-inbox:', filters: [{ field: 'eventId', value: eventId }] })) {
      // Only the original deterministic delivery ID acknowledges event routing.
      if (row.value.id === deliveryId(row.value.connectionId, eventId)) delivered.push(row.value);
    }
    return delivered;
  }

  private async routeStored(eventId: string): Promise<SkillConnectionInboxItem[]> {
    for (;;) {
      const saved = await this.core.readRecord<SkillNodeEvent>('records', `skill-event:${eventId}`);
      if (!saved || saved.value.schemaVersion !== 1 || saved.value.id !== eventId) throw new Error('找不到已保存的节点事件');
      const event = saved.value;
      if (event.routingComplete) return this.deliveries(eventId);
      await this.hooks.beforeRoute?.(event);
      const owner = await this.hooks.resolveTarget?.(event);
      const catalog = await this.currentCatalog();
      const release = this.core.dependencies.retain(catalog.stamp);
      try {
        const target = event.targetConnectionId ?? (event.origin === 'user' ? event.connectionId : undefined) ?? owner ?? undefined;
        const delivered: SkillConnectionInboxItem[] = [];
        if (target) {
          const receipt = await this.core.readRecord<SkillConnectionInboxItem>('records', `skill-inbox:${deliveryId(target, event.id)}`);
          if (receipt) {
            if (receipt.value.eventId !== event.id || receipt.value.connectionId !== target) throw new Error('事件投递标识已用于不同内容');
            delivered.push(receipt.value);
          }
        }
        const candidates = delivered.length || owner === null ? [] : target ? [target] : [...catalog.subscriptions.get(subscriptionKey(event.noteId, event.name)) ?? []]
          .sort((a, b) => Number(!!catalog.relations.get(a)?.value.defaultFollowUp) - Number(!!catalog.relations.get(b)?.value.defaultFollowUp));
        const writes: RecordCommitWrite[] = [];
        let explicitRoute = false;
        for (const connectionId of candidates) {
          const row = catalog.relations.get(connectionId);
          if (!row) continue;
          const relation = row.value;
          const owned = owner === relation.id;
          if (relation.defaultFollowUp && !target && explicitRoute) continue;
          const userMessage = event.origin === 'user' && event.connectionId === relation.id && event.name === 'user.message';
          const subscription = userMessage ? undefined : relation.subscriptions.find(item => item.noteId === event.noteId && item.events.includes(event.name));
          const handoffOrigin = event.handoff?.connectionId === relation.id;
          const handoff = event.handoff?.sessionId ? event.handoff : undefined;
          const causeChain = handoffOrigin && event.cause?.chain.at(-1) === relation.id ? event.cause.chain.slice(0, -1) : event.cause?.chain ?? [];
          if ((!userMessage && !owned && !subscription) || !owned && causeChain.includes(relation.id)) continue;
          if (!owned && !userMessage && event.sessionSource?.sessionId
            && event.sessionSource.sessionId === await connectionSession(this.core, relation.id)) continue;
          if (!target && subscription?.filters?.some(filter => filter.event === event.name && ('equals' in filter ? atPointer(event.payload, filter.pointer) !== filter.equals : atPointer(event.payload, filter.pointer) === filter.notEquals))) continue;
          if (!owned && subscription?.boundEvents?.includes(event.name)
            && (!event.objectId || !catalog.boundObjects.has(JSON.stringify([relation.id, event.noteId, event.objectId])))) {
            if (!relation.defaultFollowUp) explicitRoute = true;
            continue;
          }
          const eventJoinedAt = subscription?.eventJoinedAt && Object.hasOwn(subscription.eventJoinedAt, event.name) ? subscription.eventJoinedAt[event.name]! : 0;
          const startedAt = Math.max(relation.startedAt ?? relation.createdAt, subscription?.joinedAt ?? 0, eventJoinedAt);
          if (owned) {
            // The current owning record is stronger than the generic intake
            // subscription. Later materials must reach that same owner.
          } else if (userMessage) {
            if (event.occurredAt < relation.createdAt) continue;
          } else {
            if (event.occurredAt < startedAt) continue;
            if (event.occurredAt === startedAt) {
              // Revisions must prove ordering at the activation boundary.
              const eventOrder = saved.revision.match(/^(\d+)-(\d+)$/);
              const activationOrder = (relation.startedRevision ?? row.revision).match(/^(\d+)-(\d+)$/);
              if (!eventOrder || !activationOrder || eventOrder[1] !== activationOrder[1] || Number(eventOrder[2]) <= Number(activationOrder[2])) continue;
            }
          }
          if (!relation.defaultFollowUp) explicitRoute = true;
          if (relation.startedAt === undefined && !relation.enabled) continue;
          if (this.hooks.accepts && !await this.hooks.accepts(event, relation.id)) continue;
          const id = deliveryId(relation.id, event.id);
          const key = `skill-inbox:${id}`;
          const existing = await this.core.readRecord<SkillConnectionInboxItem>('records', key);
          if (existing) {
            if (existing.value.eventId !== event.id || existing.value.connectionId !== relation.id) throw new Error('事件投递标识已用于不同内容');
            delivered.push(existing.value); continue;
          }
          const item: SkillConnectionInboxItem = {
            schemaVersion: 1, id, connectionId: relation.id, eventId: event.id, noteId: event.noteId, name: event.name,
            ...(event.objectId ? { objectId: event.objectId } : {}),
            ...(event.objectLabel ? { objectLabel: event.objectLabel } : {}),
            ...(event.objectRevision ? { objectRevision: event.objectRevision } : {}),
            ...(handoff ? { handoff } : {}),
            status: 'pending', receivedAt: Date.now(),
          };
          writes.push({ table: 'records', key, value: item, expectedRevision: null });
          delivered.push(item);
        }
        // A required destination is a durable request, not an optional broadcast.
        // Keep it pending until this exact target can accept it; never choose another relation.
        if (target && owner !== null && !delivered.length) return [];
        writes.push({ table: 'records', key: saved.key, value: { ...event, routingComplete: true }, expectedRevision: saved.revision });
        try {
          await this.core.commitRecords(writes, {
            // Drain prior relation writes and exclude changes until this routing generation is committed.
            scopes: [{ table: 'connections', prefix: '' }, { table: 'records', prefix: 'skill-binding:' }],
            verify: () => { if (!this.core.dependencies.current(catalog.stamp)) throw new RoutingCatalogChanged(); },
          });
          return this.deliveries(eventId);
        } catch (error) {
          if (!(error instanceof RoutingCatalogChanged) && !(error instanceof RevisionConflictError)) throw error;
          // Another route may have committed, or current subscriptions changed. Reload durable facts.
        }
      } finally { release(); }
    }
  }
}

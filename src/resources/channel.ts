import { HttpError } from '../http/status-error';
import { difference } from './delta';
import { boundedJsonStringify, JsonLimitError, utf8Bytes } from './bounded-json';
import { DISPLAY_RESOURCE_LIMITS, isDisplayResource } from './display-limits';
import { randomUUID } from 'node:crypto';
import type { ResourceRegistry } from './registry';
import { RESOURCE_CHANNEL_EXPIRED, type ResourceRequest, type ResourceScope, type ResourceSnapshot } from './types';

export interface ResourceSink { write(frame: string): boolean; close(): void; onDrain(listener: () => void): () => void }
type Subscription = { managed: boolean; stop: () => void; snapshot?: ResourceSnapshot; error?: string };
type Channel = {
  id: string; scope: ResourceScope;
  subscriptions: Map<string, Subscription>;
  sink?: ResourceSink; stopDrain?: () => void; blocked: boolean; syncing?: boolean;
  pending: Set<string>; delivered: Map<string, ResourceSnapshot>;
  attachDeadline?: ReturnType<typeof setTimeout>;
};
/** Channels live only as long as their stream. Reconnect registers again and
 * reads current values; there is no event history or detached subscription lease. */
export class ResourceChannels {
  private channels = new Map<string, Channel>();
  constructor(private readonly resources: ResourceRegistry, private readonly bounds: { subscriptions: number; attachTimeoutMs?: number } = { subscriptions: 1024 }) {}
  create(scope: ResourceScope, id: string = randomUUID()) {
    if (!/^[a-zA-Z0-9-]{1,100}$/.test(id) || this.channels.has(id)) throw new HttpError(400, 'Invalid resource channel');
    const channel: Channel = { id, scope: { ...scope, displayPage: id }, subscriptions: new Map(), blocked: false, pending: new Set(), delivered: new Map() };
    this.channels.set(id, channel);
    // Bootstrap reads may create a channel before its stream arrives. Bound this
    // pre-attachment lifetime; detached streams are still dropped immediately.
    channel.attachDeadline = setTimeout(() => {
      if (this.channels.get(id) === channel && !channel.sink) this.drop(id);
    }, this.bounds.attachTimeoutMs ?? 30_000);
    channel.attachDeadline.unref?.();
    return { id, epoch: this.resources.dependencies.epoch };
  }
  has(id: string) { return this.channels.has(id); }
  private get(id: string) { const channel = this.channels.get(id); if (!channel) throw new HttpError(410, RESOURCE_CHANNEL_EXPIRED, 'resource-channel-expired'); return channel; }
  subscribe(id: string, subscriptionId: string, request: ResourceRequest) {
    const channel = this.get(id);
    if (!subscriptionId || subscriptionId.length > 128) throw new HttpError(400, 'Invalid subscription id');
    this.unsubscribe(id, subscriptionId);
    if (channel.subscriptions.size >= this.bounds.subscriptions) throw new HttpError(429, 'Resource subscription limit exceeded');
    const subscription: Subscription = { managed: request.displayContract === 1 && isDisplayResource(request.name), stop: () => {} };
    channel.subscriptions.set(subscriptionId, subscription);
    try {
      const stop = this.resources.subscribe(request, { ...channel.scope, displayContract: request.displayContract, displayNoteId: request.displayNoteId }, snapshot => {
        if (channel.subscriptions.get(subscriptionId) !== subscription) return;
        // Reject before retaining the new result, even when the peer is blocked.
        let json: string | undefined;
        try { if (subscription.managed) json = boundedJsonStringify({ subscriptionId, snapshot }, DISPLAY_RESOURCE_LIMITS.jsonBytes); }
        catch (error) { this.reject(channel, subscriptionId, error); return; }
        subscription.snapshot = snapshot;
        subscription.error = undefined;
        this.deliver(channel, subscriptionId, snapshot, json);
      });
      // Cached delivery can synchronously close the sink before subscribe returns.
      if (channel.subscriptions.get(subscriptionId) === subscription) subscription.stop = stop;
      else stop();
    } catch (error) {
      if (channel.subscriptions.get(subscriptionId) === subscription) this.unsubscribe(id, subscriptionId);
      throw error;
    }
    return { accepted: true };
  }
  unsubscribe(id: string, subscriptionId: string) {
    const channel = this.channels.get(id); if (!channel) return { accepted: true };
    const subscription = channel.subscriptions.get(subscriptionId);
    channel.subscriptions.delete(subscriptionId); channel.pending.delete(subscriptionId); channel.delivered.delete(subscriptionId); subscription?.stop();
    return { accepted: true };
  }
  read(id: string, request: ResourceRequest, signal?: AbortSignal, revalidate = false) { return this.resources.read(request, { ...this.get(id).scope, displayContract: request.displayContract, displayNoteId: request.displayNoteId }, signal, revalidate); }
  attach(id: string, sink: ResourceSink) {
    const channel = this.get(id), previous = channel.sink;
    clearTimeout(channel.attachDeadline); channel.attachDeadline = undefined;
    channel.stopDrain?.();
    // Retire the old sink only after replacing its identity. A synchronous close
    // callback must not drop the new owner, nor may a late detach drop a new channel.
    channel.sink = sink;
    previous?.close();
    channel.blocked = false; channel.syncing = true;
    channel.stopDrain = sink.onDrain(() => this.flush(channel));
    channel.delivered.clear();
    for (const [key, subscription] of channel.subscriptions) if (subscription.snapshot || subscription.error) channel.pending.add(key);
    this.flush(channel);
    return () => {
      if (this.channels.get(id) === channel && channel.sink === sink) this.drop(id);
    };
  }
  private reject(channel: Channel, subscriptionId: string, error: unknown) {
    const subscription = channel.subscriptions.get(subscriptionId);
    if (!subscription) return;
    subscription.error = error instanceof JsonLimitError ? error.message : 'Display resource is not valid JSON';
    if (!channel.sink || channel.blocked) { channel.pending.add(subscriptionId); return; }
    this.emit(channel, 'resource-error', boundedJsonStringify({ subscriptionId, error: subscription.error }, DISPLAY_RESOURCE_LIMITS.jsonBytes));
  }
  private deliver(channel: Channel, subscriptionId: string, snapshot: ResourceSnapshot, prepared?: string) {
    if (!channel.sink || channel.blocked) {
      // Retain one latest snapshot per subscription, never a queue of payloads.
      channel.pending.add(subscriptionId);
      return;
    }
    const managed = channel.subscriptions.get(subscriptionId)?.managed === true;
    const serialize = (value: unknown) => managed ? boundedJsonStringify(value, DISPLAY_RESOURCE_LIMITS.jsonBytes) : JSON.stringify(value);
    let json: string;
    try { json = prepared ?? serialize({ subscriptionId, snapshot }); }
    catch (error) { this.reject(channel, subscriptionId, error); return; }
    const previous = channel.delivered.get(subscriptionId);
    if (previous?.data !== undefined && snapshot.data !== undefined && previous.epoch === snapshot.epoch) {
      // Deltas belong only to this live stream. Bound the full result first.
      try {
        const patch = difference(previous.data, snapshot.data);
        const { data: _data, ...metadata } = snapshot;
        const delta = serialize({ subscriptionId, snapshot: metadata, baseVersion: previous.version, patch: patch ?? null });
        if (utf8Bytes(delta) < utf8Bytes(json)) json = delta;
      } catch { /* The bounded full result remains usable without a delta. */ }
    }
    channel.delivered.set(subscriptionId, snapshot);
    this.emit(channel, managed ? 'managed-resource' : 'resource', json);
  }
  private emit(channel: Channel, type: 'resource' | 'managed-resource' | 'resource-error', json: string) {
    if (channel.sink && !channel.sink.write(`event: ${type}\ndata: ${json}\n\n`)) channel.blocked = true;
  }
  private flush(channel: Channel) {
    if (!channel.sink) return;
    channel.blocked = false;
    for (const key of channel.pending) {
      channel.pending.delete(key);
      const subscription = channel.subscriptions.get(key);
      if (subscription?.snapshot && (!subscription.error || channel.delivered.get(key) !== subscription.snapshot)) this.deliver(channel, key, subscription.snapshot);
      if (subscription?.error) {
        if (channel.blocked) channel.pending.add(key);
        else this.emit(channel, 'resource-error', boundedJsonStringify({ subscriptionId: key, error: subscription.error }, DISPLAY_RESOURCE_LIMITS.jsonBytes));
      }
      if (channel.blocked) break;
    }
    if (!channel.blocked && channel.syncing) {
      channel.syncing = false;
      channel.blocked = !channel.sink.write('event: resources-synced\ndata: {}\n\n');
    }
  }
  drop(id: string) {
    const channel = this.channels.get(id); if (!channel) return;
    this.channels.delete(id); clearTimeout(channel.attachDeadline); channel.stopDrain?.();
    const sink = channel.sink; channel.sink = undefined;
    for (const subscription of channel.subscriptions.values()) subscription.stop();
    channel.subscriptions.clear(); channel.pending.clear(); channel.delivered.clear();
    sink?.close();
  }
  inspect() { return { clients: this.channels.size }; }
  close() { for (const id of [...this.channels.keys()]) this.drop(id); }
}

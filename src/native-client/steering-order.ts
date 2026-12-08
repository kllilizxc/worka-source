/** Display ordering only: never changes the agent inbox, messages, or execution. */
type Source = { readonly kind?: string; readonly rpcId?: string };
export interface SteeringInput {
  readonly requestId?: string;
  readonly id?: string;
  readonly placement?: string;
  readonly source?: Source;
}
export interface TimelineEvent {
  readonly seq: number;
  readonly type: string;
  readonly data: unknown;
}
interface EventEntry { readonly event: TimelineEvent }
export interface SteeringWindow {
  readonly revision: number;
  readonly entries: readonly EventEntry[];
  readonly change: {
    readonly kind: string;
    readonly entries?: readonly EventEntry[];
    readonly entry?: EventEntry;
  };
}
interface Observable<T> {
  getSnapshot(): T;
  subscribe(listener: () => void): () => void;
}
export interface SteeringBinding {
  readonly eventSource: Observable<SteeringWindow>;
  readonly session: Observable<{ readonly pendingSubmissions: readonly SteeringInput[] }>;
}
export interface SteeringAnchor {
  readonly seq: number;
  /** A local send follows the last observed event, even when both share a seq. */
  readonly after: number;
  readonly index: number;
}
const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** Request and message IDs occupy separate namespaces, including across reload. */
export function steeringIds(input: SteeringInput): string[] {
  const ids: string[] = [];
  const rpcId = input.requestId ?? (input.source?.kind === 'user' ? input.source.rpcId : undefined);
  if (rpcId) ids.push(`rpc:${rpcId}`);
  if (input.id) ids.push(`message:${input.id}`);
  return ids;
}
export function compareSteeringAnchors(a: SteeringAnchor, b: SteeringAnchor): number {
  return a.seq - b.seq || a.after - b.after || a.index - b.index;
}

/**
 * One mounted Session's display anchors. Journal deltas are indexed once, not
 * rescanned on every streaming token. Receipt seqs reconstruct the same order
 * on reload; a local echo retains its original position through acknowledgement.
 */
export class SteeringOrder {
  private readonly binding: SteeringBinding;
  private readonly receipts = new Map<string, SteeringAnchor>();
  private readonly local = new Map<string, SteeringAnchor>();
  private revision = -1;
  private tail = -1;
  private localIndex = 0;
  private version = 0;
  private pending: readonly SteeringInput[] | undefined;
  private readonly listeners = new Set<() => void>();
  private stops: (() => void)[] = [];

  constructor(binding: SteeringBinding) { this.binding = binding; }

  private accept = (entries: readonly EventEntry[]): void => {
    for (const { event } of entries) {
      this.tail = Math.max(this.tail, event.seq);
      if (event.type !== 'agent/inbox/spliced' || !object(event.data)
        || event.data.target !== 'next-step' || !Array.isArray(event.data.inserted)) continue;
      event.data.inserted.forEach((item: unknown, index: number) => {
        if (!object(item) || !object(item.source) || item.source.kind !== 'user') return;
        const input: SteeringInput = {
          ...(typeof item.id === 'string' ? { id: item.id } : {}),
          source: { kind: 'user', ...(typeof item.source.rpcId === 'string' ? { rpcId: item.source.rpcId } : {}) },
        };
        const ids = steeringIds(input);
        const anchor = { seq: event.seq, after: 0, index };
        // Loading older pages may reveal the initial receipt before a requeue.
        for (const id of ids) {
          const previous = this.receipts.get(id);
          if (!previous || compareSteeringAnchors(anchor, previous) < 0) {
            this.receipts.set(id, anchor);
            this.version++;
          }
        }
      });
    }
  };

  private refresh = (): void => {
    const window = this.binding.eventSource.getSnapshot();
    if (window.revision !== this.revision) {
      if (window.revision !== this.revision + 1 || window.change.kind === 'replace') {
        this.receipts.clear();
        this.tail = -1;
        this.version++;
        this.accept(window.entries);
        const firstSeq = window.entries[0]?.event.seq;
        if (firstSeq !== undefined) {
          for (const [id, anchor] of this.local) if (anchor.seq < firstSeq) this.local.delete(id);
        }
      } else if (window.change.entries) {
        this.accept(window.change.entries);
      } else if (window.change.entry) {
        this.accept([window.change.entry]);
      }
      this.revision = window.revision;
    }
    const pending = this.binding.session.getSnapshot().pendingSubmissions;
    if (pending !== this.pending) {
      for (const input of pending) {
        if (input.placement !== 'steering') continue;
        const id = steeringIds(input)[0];
        if (id && !this.local.has(id)) {
          this.local.set(id, this.receipts.get(id) ?? { seq: this.tail, after: 1, index: this.localIndex++ });
          this.version++;
        }
      }
      this.pending = pending;
    }
  };

  readonly getSnapshot = (): number => { this.refresh(); return this.version; };
  private changed = (): void => {
    const previous = this.version;
    this.refresh();
    if (previous !== this.version) for (const listener of this.listeners) listener();
  };
  readonly subscribe = (listener: () => void): (() => void) => {
    if (!this.listeners.size) {
      // Synchronous Session notifications capture the send position before a
      // later assistant append, even when React batches their renders together.
      this.stops = [this.binding.session.subscribe(this.changed), this.binding.eventSource.subscribe(this.changed)];
      this.refresh();
    }
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
      if (!this.listeners.size) { for (const stop of this.stops) stop(); this.stops = []; }
    };
  };

  anchor(input: SteeringInput): SteeringAnchor | undefined {
    const ids = steeringIds(input);
    for (const id of ids) { const value = this.local.get(id); if (value) return value; }
    for (const id of ids) { const value = this.receipts.get(id); if (value) return value; }
    return undefined;
  }
}

export interface SteeringNode {
  readonly kind: string;
  readonly anchorSeq: number;
  readonly data: unknown;
  readonly location?: { readonly kind?: string; readonly turn?: { readonly status?: string } };
}
export type SteeringEntry = { readonly kind: 'node' | 'group'; readonly key: string; readonly groupPart?: string };
export type SteeringRow<E, P> = { readonly kind: 'entry'; readonly entry: E } | { readonly kind: 'pending'; readonly input: P };

const isClosedTurnNode = (node: SteeringNode | undefined): boolean =>
  node?.location?.turn?.status === 'closed';

export function nodeSteeringInput(node: SteeringNode | undefined): SteeringInput | undefined {
  if (!node || (node.kind !== 'user' && node.kind !== 'steering') || !object(node.data)) return;
  const data = node.data;
  return {
    ...(typeof data.messageId === 'string' ? { id: data.messageId } : {}),
    ...(object(data.source) ? { source: {
      kind: typeof data.source.kind === 'string' ? data.source.kind : undefined,
      rpcId: typeof data.source.rpcId === 'string' ? data.source.rpcId : undefined,
    } } : {}),
  };
}

/**
 * Merge steer into the existing transcript, keeping non-steering tail echoes
 * separate. Groups crossing a human input are unfolded into their existing
 * members; they must not carry later output above that input as one atomic row.
 */
export function orderSteeringRows<E extends SteeringEntry, P extends SteeringInput>(
  entries: readonly E[], pending: readonly P[], readNode: (key: string) => SteeringNode | undefined,
  members: (key: string) => readonly E[] | undefined, order: Pick<SteeringOrder, 'anchor'>,
): { rows: SteeringRow<E, P>[]; tail: P[]; inputs: SteeringInput[] } {
  const flat = entries.flatMap(entry => entry.kind === 'group' ? [...(members(entry.key) ?? [])] : [entry]);
  const inputs = flat.flatMap(entry => { const input = nodeSteeringInput(readNode(entry.key)); return input ? [input] : []; });
  const observed = new Set(inputs.flatMap(steeringIds));
  const remaining = pending.filter(input => {
    const ids = steeringIds(input);
    const duplicate = ids.some(id => observed.has(id));
    for (const id of ids) observed.add(id);
    return !duplicate;
  });
  const liveInputs = flat.flatMap(entry => {
    const node = readNode(entry.key);
    if (isClosedTurnNode(node)) return [];
    const input = nodeSteeringInput(node);
    return input ? [input] : [];
  });
  const cuts: SteeringAnchor[] = [...liveInputs, ...remaining].flatMap(input => {
    if (input.placement && input.placement !== 'steering') return [];
    const anchor = order.anchor(input);
    return anchor ? [anchor] : [];
  }).sort(compareSteeringAnchors);
  const at = (entry: E): SteeringAnchor => {
    const node = readNode(entry.key);
    const input = isClosedTurnNode(node) ? undefined : nodeSteeringInput(node);
    return (input && order.anchor(input)) || { seq: node?.anchorSeq ?? Infinity, after: 0, index: 0 };
  };
  const rows: { anchor: SteeringAnchor; value: SteeringRow<E, P> }[] = [];
  const insertions: typeof rows = [];
  const addEntry = (entry: E) => {
    const node = entry.kind === 'node' ? readNode(entry.key) : undefined;
    const input = isClosedTurnNode(node) ? undefined : nodeSteeringInput(node);
    const target = input && order.anchor(input) ? insertions : rows;
    target.push({ anchor: at(entry), value: { kind: 'entry', entry } });
  };
  for (const entry of entries) {
    if (entry.kind === 'node') { addEntry(entry); continue; }
    const group = members(entry.key) ?? [];
    const first = group[0], last = group.at(-1);
    const start = first ? at(first) : { seq: Infinity, after: 0, index: 0 };
    const end = last ? at(last) : start;
    // A boundary cannot disappear inside the folded process group's DOM.
    if (cuts.some(cut => compareSteeringAnchors(start, cut) < 0 && compareSteeringAnchors(cut, end) < 0)) {
      for (const member of group) addEntry(member);
    } else rows.push({ anchor: start, value: { kind: 'entry', entry } });
  }
  const tail: P[] = [];
  for (const input of remaining) {
    const anchor = input.placement === 'transcript' || input.placement === 'queued' ? undefined : order.anchor(input);
    if (anchor) insertions.push({ anchor, value: { kind: 'pending', input } });
    else tail.push(input);
  }
  // Only steer moves. Preserve native order for controls, turn tails and all
  // ordinary nodes, whose placement can deliberately differ from anchorSeq.
  insertions.sort((a, b) => compareSteeringAnchors(a.anchor, b.anchor));
  const merged: SteeringRow<E, P>[] = [];
  let next = 0;
  for (const row of rows) {
    while (next < insertions.length && compareSteeringAnchors(insertions[next]!.anchor, row.anchor) < 0) {
      merged.push(insertions[next++]!.value);
    }
    merged.push(row.value);
  }
  while (next < insertions.length) merged.push(insertions[next++]!.value);
  return { rows: merged, tail, inputs: [...inputs, ...remaining] };
}

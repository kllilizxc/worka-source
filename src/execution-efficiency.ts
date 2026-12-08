import { READ_ONLY_AGENT_GRANT } from './agent-grants';
import { workaMarker } from './message-source';
import { contextSegmentSizes, relayTool } from './relay-context';
import { isRepeatableRpcRead } from './rpc-methods';

type Event = { type: string; time?: number; seq?: number; data: any };
type Usage = { inputTokens: number; outputTokens: number; totalTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number; reasoningTokens?: number };
export type ExecutionEfficiency = {
  scope: 'native-turn'; turn: number; sharedRequests: number;
  elapsedMs?: number; streamAttempts: number; retries: number; failedAttempts: number;
  toolCalls: number; providerActivityItems: number;
  usageStatus: 'complete' | 'partial' | 'unknown'; usage?: Usage;
  contextSegments: { name: string; bytes: number; characters: number; observations: number; references?: ContextReferenceObservation[] }[];
};

export function isExecutionEfficiency(value: unknown): value is ExecutionEfficiency {
  if (!value || typeof value !== 'object') return false;
  const row = value as Record<string, any>;
  const count = (n: unknown) => Number.isSafeInteger(n) && (n as number) >= 0;
  return row.scope === 'native-turn' && ['turn', 'sharedRequests', 'streamAttempts', 'retries', 'failedAttempts', 'toolCalls', 'providerActivityItems'].every(key => count(row[key]))
    && (row.elapsedMs === undefined || count(row.elapsedMs))
    && ['complete', 'partial', 'unknown'].includes(row.usageStatus)
    && (row.usage === undefined || (typeof row.usage === 'object' && row.usage !== null && count(row.usage.inputTokens) && count(row.usage.outputTokens)
      && ['totalTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens'].every(key => row.usage[key] === undefined || count(row.usage[key]))))
    && Array.isArray(row.contextSegments) && row.contextSegments.every((segment: any) => segment && typeof segment.name === 'string'
      && ['bytes', 'characters', 'observations'].every(key => count(segment[key]))
      && (segment.references === undefined || Array.isArray(segment.references) && segment.references.every((row: any) => row && typeof row.segment === 'string' && typeof row.reference === 'string' && typeof row.tool === 'string' && typeof row.callId === 'string' && ['succeeded', 'failed', 'unknown'].includes(row.outcome))));
}

function requestTurns(events: readonly Event[], requestId: string): number[] {
  let active: number | undefined, pending = false;
  const turns = new Set<number>();
  for (const event of events) {
    if (event.type === 'turn/start') { active = event.data.turn; if (pending && active !== undefined) { turns.add(active); pending = false; } }
    if (event.type === 'user/message' && ((event.data.source?.kind === 'user' && event.data.source.rpcId === requestId) || workaMarker(event.data.source) === `workbench/${requestId}`)) {
      if (active !== undefined) turns.add(active);
      pending = active === undefined;
    }
    if (event.type === 'turn/end') active = undefined;
  }
  return [...turns];
}

function requestTurn(events: readonly Event[], requestId: string): number | undefined {
  return requestTurns(events, requestId).at(-1);
}

const READ_ONLY_TOOLS = new Set([...(READ_ONLY_AGENT_GRANT.nativeTools ?? []), 'image_view', 'web_search', 'plan_update']);

function toolCallActed(event: Event): boolean {
  if (event.type !== 'tool/call') return false;
  const rawName = event.data?.name;
  if (typeof rawName !== 'string' || !rawName) return false;
  const relay = rawName === 'relay_codex_activity' || rawName === 'relay_claude_activity' ? relayTool(event.data.arguments) : undefined;
  const name = relay ? relay.tool : rawName;
  if (!name) return false;
  if (name === 'workbench') {
    let body = relay ? relay.workbenchInput : event.data.arguments;
    if (relay && body === undefined) return false;
    if (typeof body === 'string') try { body = JSON.parse(body); } catch { return true; }
    return !isRepeatableRpcRead(body);
  }
  if (relay?.phase && relay.phase !== 'started') return false;
  return !READ_ONLY_TOOLS.has(name);
}

export async function requestTurnActed(
  events: readonly Event[],
  requestId: string,
  readChildEvents?: (childSessionId: string) => Promise<readonly Event[]>,
): Promise<boolean | undefined> {
  const matchedTurns = requestTurns(events, requestId);
  if (!matchedTurns.length) return undefined;
  const targets = new Set<number>(matchedTurns);
  let active: number | undefined, started: number | undefined, finished: number | undefined;
  const children = new Set<string>();
  for (const event of events) {
    if (event.type === 'turn/start') {
      active = event.data.turn;
      if (active !== undefined && targets.has(active) && started === undefined && event.time !== undefined) started = event.time;
    }
    if (event.data?.turn !== undefined && targets.has(event.data.turn) && toolCallActed(event)) return true;
    if (active !== undefined && targets.has(active) && event.type === 'subagent/catalog' && typeof event.data?.childId === 'string') children.add(event.data.childId);
    if (event.type === 'turn/end') {
      if (event.data.turn !== undefined && targets.has(event.data.turn) && event.time !== undefined) finished = event.time;
      active = undefined;
    }
  }
  if (!readChildEvents) return false;
  for (const childId of children) {
    for (const event of await readChildEvents(childId)) {
      if (started !== undefined && event.time !== undefined && event.time < started) continue;
      if (finished !== undefined && event.time !== undefined && event.time > finished) continue;
      if (toolCallActed(event)) return true;
      if (event.type === 'subagent/catalog' && typeof event.data?.childId === 'string') children.add(event.data.childId);
    }
  }
  return false;
}

/** Rebuildable from native history. Several requests may share one turn:
 * consumers must group by sessionId + turn, rather than summing their rows. */
export function requestEfficiency(events: readonly Event[], requestId: string): ExecutionEfficiency | undefined {
  const target = requestTurn(events, requestId);
  if (target === undefined) return;
  const result: ExecutionEfficiency = { scope: 'native-turn', turn: target, sharedRequests: 0, streamAttempts: 0, retries: 0,
    failedAttempts: 0, toolCalls: 0, providerActivityItems: 0, usageStatus: 'unknown', contextSegments: [] };
  let active: number | undefined, started: number | undefined, finished: number | undefined, snapshot: { name: string; text: string }[] = [];
  let reported = 0;
  const usages: Usage[] = [], steps = new Map<number, number>(), requests = new Set<string>(), calls = new Set<string>(), activities = new Set<string>();
  const segments = new Map<string, ExecutionEfficiency['contextSegments'][number]>();
  for (const event of events) {
    const data = event.data;
    if (event.type === 'turn/start') { active = data.turn; if (active === target) started = event.time; }
    if (event.type === 'user/message') {
      if (data.source?.kind === 'runtime-context') {
        snapshot = data.source.form === 'snapshot' ? data.source.sections.filter((section: { name: string }) => section.name.startsWith('workbench:')) : [];
      }
      const marker = workaMarker(data.source);
      const rpcId = data.source?.kind === 'user' ? data.source.rpcId : undefined;
      if (active === target && (rpcId || marker?.startsWith('workbench/') && !marker.startsWith('workbench/context') && !marker.startsWith('workbench/task/'))) requests.add(rpcId ?? marker);
    }
    if (data.turn === target && (event.type === 'assistant/message' || event.type === 'assistant/attempt')) {
      const content = data.message?.content;
      if (event.type === 'assistant/message' && data.stream?.length === 0 && content?.length
        && content.every((block: any) => block.type === 'tool-call' && block.name === 'relay_codex_activity')) continue;
      result.streamAttempts++;
      steps.set(data.step, (steps.get(data.step) ?? 0) + 1);
      const raw = (data.stream ?? []).filter((record: any) => record.type === 'chunk').map((record: any) => record.chunk);
      const finish = raw.findLast((chunk: any) => chunk.type === 'finish');
      if (event.type === 'assistant/attempt' || data.interrupted || finish?.reason?.kind === 'error' || finish?.reason?.kind === 'aborted') result.failedAttempts++;
      const usage = data.usage ?? raw.findLast((chunk: any) => chunk.type === 'usage')?.usage;
      if (usage && Number.isSafeInteger(usage.inputTokens) && usage.inputTokens >= 0 && Number.isSafeInteger(usage.outputTokens) && usage.outputTokens >= 0) { usages.push(usage); reported++; }
      for (const sample of contextSegmentSizes(snapshot)) {
        const prior = segments.get(sample.name) ?? { name: sample.name, bytes: 0, characters: 0, observations: 0 };
        prior.bytes += sample.bytes; prior.characters += sample.characters; prior.observations++;
        segments.set(sample.name, prior);
      }
    }
    if (event.type === 'tool/call' && data.turn === target) {
      if (data.name === 'relay_codex_activity') {
        try { const item = JSON.parse(data.arguments); if (item.threadId && item.turnId && item.itemId) activities.add(JSON.stringify([item.threadId, item.turnId, item.itemId])); } catch { /* Malformed presentation is not a measured tool call. */ }
      } else calls.add(data.callId);
    }
    if (event.type === 'turn/end') { if (data.turn === target) finished = event.time; active = undefined; }
  }
  if (started !== undefined && finished !== undefined && finished >= started) result.elapsedMs = finished - started;
  result.sharedRequests = Math.max(1, requests.size);
  result.retries = [...steps.values()].reduce((sum, count) => sum + count - 1, 0);
  result.toolCalls = calls.size; result.providerActivityItems = activities.size;
  const references = contextReferenceObservations(events).filter(row => row.turn === target);
  result.contextSegments = [...segments.values()].map(segment => {
    const followed = references.filter(row => row.segment === segment.name);
    return followed.length ? { ...segment, references: followed } : segment;
  });
  result.usageStatus = reported === 0 ? 'unknown' : reported === result.streamAttempts ? 'complete' : 'partial';
  if (usages.length) {
    result.usage = { inputTokens: 0, outputTokens: 0 };
    for (const key of ['inputTokens', 'outputTokens', 'totalTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens'] as const) {
      if (usages.every(usage => Number.isSafeInteger(usage[key]) && usage[key]! >= 0)) result.usage[key] = usages.reduce((sum, usage) => sum + usage[key]!, 0);
    }
  }
  return result;
}

export type ContextReferenceObservation = {
  segment: string; reference: string; tool: string; callId: string;
  outcome: 'succeeded' | 'failed' | 'unknown'; turn?: number;
};

export type ContextReferenceCheckpoint = {
  afterSeq: number;
  snapshot: { name: string; text: string }[];
  calls: [string, ContextReferenceObservation[]][];
};

/** The same fold serves full request evidence and incremental turn-end capture.
 * Its checkpoint contains reference facts and the active context, not old events. */
export class ContextReferenceAccumulator {
  private afterSeq: number;
  private snapshot: ContextReferenceCheckpoint['snapshot'];
  private readonly calls: Map<string, ContextReferenceObservation[]>;
  constructor(checkpoint?: ContextReferenceCheckpoint) {
    this.afterSeq = checkpoint?.afterSeq ?? -1;
    this.snapshot = checkpoint?.snapshot ?? [];
    this.calls = new Map(checkpoint?.calls ?? []);
  }
  observe(event: Event): void {
    const { type, data } = event;
    if (event.seq !== undefined) this.afterSeq = event.seq;

    if (type === 'user/message' && data.source?.kind === 'runtime-context') {
      this.snapshot = data.source.form === 'snapshot' ? (data.source.sections ?? []).filter((section: any) => typeof section.name === 'string' && section.name.startsWith('workbench:') && typeof section.text === 'string') : [];
    }
    if (type === 'tool/call' && typeof data.callId === 'string' && !this.calls.has(data.callId)) {
      let args: any;
      try { args = typeof data.arguments === 'string' ? JSON.parse(data.arguments) : data.arguments; } catch { return; }
      if (!args || typeof args !== 'object') return;
      const tool = String(data.name);
      const targets: string[] = [];
      if (['read', 'grep', 'glob'].includes(tool)) {
        for (const key of ['path', 'file_path', 'filePath', 'directory', 'cwd']) if (typeof args[key] === 'string') targets.push(args[key]);
        if (Array.isArray(args.paths)) targets.push(...args.paths.filter((path: unknown) => typeof path === 'string'));
      } else if (tool === 'workbench') {
        const method = args.method;
        const input = args.input ?? args.params ?? args;
        if (typeof method !== 'string' || !(method === 'call' ? input?.kind === 'query'
          : /\.(read|get|describe|find|list|discover|timeline|failures|events|query)$/.test(method))) return;
        for (const key of ['noteId', 'runId', 'connectionId', 'desktopId', 'id', 'path', 'ref']) if (typeof input[key] === 'string') targets.push(input[key]);
      } else return;
      const rows: ContextReferenceObservation[] = [];
      for (const segment of this.snapshot) for (const reference of new Set(targets)) {
        // Full token boundaries avoid attributing note `a` to every word containing a.
        const escaped = reference.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        if (!reference || !new RegExp(`(^|[^\\p{L}\\p{N}_/.-])${escaped}(?=$|[^\\p{L}\\p{N}_/.-])`, 'u').test(segment.text)) continue;
        rows.push({ segment: segment.name, reference, tool, callId: data.callId, outcome: 'unknown', ...(typeof data.turn === 'number' ? { turn: data.turn } : {}) });
      }
      this.calls.set(data.callId, rows);
    }
    if (type === 'tool/result') {
      const id = data.callId ?? data.message?.source?.callId ?? data.message?.toolCallId;
      for (const row of this.calls.get(id) ?? []) row.outcome = data.error || data.message?.isError ? 'failed' : 'succeeded';
    }
  }
  checkpoint(): ContextReferenceCheckpoint { return { afterSeq: this.afterSeq, snapshot: this.snapshot, calls: [...this.calls] }; }
  observations(): ContextReferenceObservation[] { return [...this.calls.values()].flat(); }
}

/** Observations are native executed calls, never assistant prose claiming a read.
 * A grep/glob records a lookup of its root, not proof that every matched file was read. */
export function contextReferenceObservations(events: readonly Event[]): ContextReferenceObservation[] {
  const accumulator = new ContextReferenceAccumulator();
  for (const event of events) accumulator.observe(event);
  return accumulator.observations();
}

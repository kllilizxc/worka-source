/**
 * Typed connections: plain TypeScript that runs when a member note emits an
 * event, before the connection's Agent sees it. The script only states the
 * business rule; Worka finds the member notes, selects each current implementation,
 * derives write IDs from the event and records every call.
 *
 * ```ts
 * import { defineConnection, connectionRole, skip } from '@dsh-workbench/runtime/connection';
 * const desk = connectionRole<typeof import('../desk/actions')>()({ queries: ['task'], actions: ['recordPreviewDelivery'], events: ['tasks.candidateReady'] });
 * const preview = connectionRole<typeof import('../preview/actions')>()({ actions: ['receive'] });
 * export default defineConnection({ roles: { desk, preview }, on: {
 *   'desk.tasks.candidateReady': async (event, { desk, preview }) => {
 *     const task = await desk.query.task({ delegationId: event.payload.delegationId });
 *     if (task.candidate?.revision !== event.payload.revision) return skip('Old candidate');
 *     await preview.action.receive(event.payload);
 *   },
 * } });
 * ```
 *
 * This module has no runtime imports so the host can provide it to connection
 * scripts that live outside any package.
 */

import type { InputOf, NoteOperation, OutputOf } from './capabilities';
import type { DecideChoice, DecideItem, DecideRequest, DecideResult, DecideVerdict, DecideBackend } from './decide-types';
export type { DecideChoice, DecideItem, DecideRequest, DecideResult, DecideVerdict, DecideBackend };

export type RoleQueryName<M> = Extract<{ [K in keyof M]: M[K] extends NoteOperation<any, any, 'query'> ? K : never }[keyof M], string>;
export type RoleActionName<M> = Extract<{ [K in keyof M]: M[K] extends NoteOperation<any, any, 'action' | 'mutation'> ? K : never }[keyof M], string>;
type Client<R> = undefined extends InputOf<R> ? (input?: InputOf<R>) => Promise<OutputOf<R>> : (input: InputOf<R>) => Promise<OutputOf<R>>;
type ActionClient<R> = (input: InputOf<R>, options?: { key?: string }) => Promise<OutputOf<R>>;

declare const roleModule: unique symbol;
export interface ConnectionRoleSpec<Q extends string, A extends string, E extends string> {
  /** Queries this role must offer; Worka matches member notes by them. */
  queries?: readonly Q[];
  actions?: readonly A[];
  /** Events this connection handles from this role. */
  events?: readonly E[];
}
export interface ConnectionRole<M = unknown, Q extends string = string, A extends string = string, E extends string = string> extends ConnectionRoleSpec<Q, A, E> {
  readonly [roleModule]?: M;
}
const freezeRole = (spec: ConnectionRoleSpec<string, string, string>) => Object.freeze({ queries: [...spec.queries ?? []], actions: [...spec.actions ?? []], events: [...spec.events ?? []] });
/**
 * One member's part in the connection. Type it from that note's actions
 * module with a type-only import, so names and call shapes are checked:
 * `connectionRole<typeof import('../desk/actions')>()({ queries: ['task'] })`.
 * `connectionRole({ queries: ['task'] })` declares an untyped role.
 */
export function connectionRole<M>(): <const Q extends RoleQueryName<M> = never, const A extends RoleActionName<M> = never, const E extends string = never>(spec: ConnectionRoleSpec<Q, A, E>) => ConnectionRole<M, Q, A, E>;
export function connectionRole<const Q extends string = never, const A extends string = never, const E extends string = never>(spec: ConnectionRoleSpec<Q, A, E>): ConnectionRole<unknown, Q, A, E>;
export function connectionRole(spec?: ConnectionRoleSpec<string, string, string>): unknown {
  return spec ? freezeRole(spec) : (typed: ConnectionRoleSpec<string, string, string>) => freezeRole(typed);
}

export interface RoleClient<M, Q extends string, A extends string> {
  readonly noteId: string;
  readonly name: string;
  readonly query: { readonly [K in Q]: K extends keyof M ? Client<M[K]> : (input?: unknown) => Promise<any> };
  /**
   * Writes reuse one ID per event, role and action, so a repeated delivery
   * never repeats the write. Pass `key` when one event writes the same
   * action more than once.
   */
  readonly action: { readonly [K in A]: K extends keyof M ? ActionClient<M[K]> : (input?: unknown, options?: { key?: string }) => Promise<any> };
}
type Clients<R> = { readonly [K in keyof R]: R[K] extends ConnectionRole<infer M, infer Q, infer A, string> ? RoleClient<M, Q, A> : never };
type EventKeys<R> = { [K in keyof R]: R[K] extends ConnectionRole<any, any, any, infer E> ? `${K & string}.${E}` : never }[keyof R];

export interface ConnectionEvent<P = any> {
  id: string;
  noteId: string;
  name: string;
  payload: P;
  objectId?: string;
  objectRevision?: string;
}
export type ConnectionResult =
  | { outcome: 'completed'; summary?: string; title?: string }
  | { outcome: 'skipped'; summary: string }
  /** Ask the connection's Agent to take over, with this note. */
  | { outcome: 'agent'; summary?: string };
export type ConnectionHandler<R> = (event: ConnectionEvent, roles: Clients<R>, context: ConnectionContext) => void | ConnectionResult | Promise<void | ConnectionResult>;
export interface ConnectionDefinition<R extends Record<string, ConnectionRole<any, any, any, any>>> {
  roles: R;
  on: { [K in EventKeys<R>]?: ConnectionHandler<R> };
}

export interface ConnectionRecordRef { noteId: string; recordId: string }
export interface ConnectionRecordLinkDeclaration {
  source: ConnectionRecordRef;
  target: ConnectionRecordRef;
  label?: string;
}

const linkText = (value: unknown, field: string, maxLength: number) => {
  if (typeof value !== 'string' || !value.trim() || value.length > maxLength || value.includes('\0'))
    throw new TypeError(`${field} must be a nonempty string of at most ${maxLength} characters`);
  return value;
};

/** Validate and collapse repeated declarations; the first declaration supplies the label. */
export function normalizeConnectionRecordLinks(value: unknown): ConnectionRecordLinkDeclaration[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new TypeError('connection links must be an array');
  const result: ConnectionRecordLinkDeclaration[] = [], seen = new Set<string>();
  for (const [index, raw] of value.entries()) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new TypeError(`connection links[${index}] must be an object`);
    const item = raw as Record<string, unknown>;
    const ref = (input: unknown, field: string): ConnectionRecordRef => {
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError(`${field} must include noteId and recordId`);
      const candidate = input as Record<string, unknown>;
      return { noteId: linkText(candidate.noteId, `${field}.noteId`, 256), recordId: linkText(candidate.recordId, `${field}.recordId`, 512) };
    };
    const source = ref(item.source, `connection links[${index}].source`);
    const target = ref(item.target, `connection links[${index}].target`);
    if (source.noteId === target.noteId && source.recordId === target.recordId) throw new TypeError(`connection links[${index}] cannot link a record to itself`);
    if (item.label !== undefined && typeof item.label !== 'string') throw new TypeError(`connection links[${index}].label must be a string`);
    const label = item.label === undefined || !item.label.trim()
      ? target.recordId : linkText(item.label, `connection links[${index}].label`, 160).trim();
    const identity = JSON.stringify([source.noteId, source.recordId, target.noteId, target.recordId]);
    if (seen.has(identity)) continue;
    seen.add(identity);
    result.push({ source, target, label });
  }
  return result;
}

const definitionKey = Symbol.for('worka.connection.v1');
export function defineConnection<const R extends Record<string, ConnectionRole<any, any, any, any>>>(definition: ConnectionDefinition<R>): ConnectionDefinition<R> {
  for (const key of Object.keys(definition.on)) {
    const dot = key.indexOf('.');
    const role = definition.roles[key.slice(0, dot)];
    if (dot < 1 || !role) throw new Error(`Connection handler "${key}" must start with a role name`);
    if (!role.events?.includes(key.slice(dot + 1))) throw new Error(`Connection handler "${key}" needs "${key.slice(dot + 1)}" in that role's events`);
  }
  return Object.freeze({ ...definition, [definitionKey]: true });
}

/** Nothing to do for this event; recorded with the reason, the Agent is not woken. */
export const skip = (summary: string): ConnectionResult => ({ outcome: 'skipped', summary });
/** Handled; `summary` is what the connection's history shows. */
export const done = (summary?: string, options: { title?: string } = {}): ConnectionResult => ({ outcome: 'completed', ...(summary ? { summary } : {}), ...(options.title ? { title: options.title } : {}) });
/** Hand the event to the connection's Agent, with what the script found. */
export const handoff = (summary?: string): ConnectionResult => ({ outcome: 'agent', ...(summary ? { summary } : {}) });

/** What the host provides; calls use current public note interfaces on the same desktop. */
export interface ConnectionNode { noteId: string; name: string; capabilities: { queries: string[]; actions: string[]; events: string[] } }
export interface ConnectionObjectRef { noteId: string; objectId: string }
export interface ConnectionBinding {
  kind: string;
  source: ConnectionObjectRef;
  target: ConnectionObjectRef;
}
export interface ConnectionState { revision: string; bindings: ConnectionBinding[] }
export interface ConnectionContext {
  readonly state: {
    read(): Promise<ConnectionState>;
    /** Replace the binding collection using the revision read. Preserve links you still need. */
    update(state: ConnectionState, options?: { key?: string }): Promise<ConnectionState>;
  };
  /**
   * Batch classification via Decisions API with automatic fallback to host lightweight
   * inference and safe `fallback` (`confidence: 0`, `degraded: true`) when unconfigured or offline.
   */
  decide<const T extends string = string>(request: DecideRequest<T>, options?: { key?: string }): Promise<DecideResult<T>>;
}
export interface ConnectionApi {
  state?: {
    read(): Promise<ConnectionState>;
    update(request: ConnectionState & { operationId: string }): Promise<ConnectionState>;
  };
  decide?(request: DecideRequest<string> & { operationId: string }): Promise<DecideResult<string>>;
  describe(): Promise<ConnectionNode[]>;
  query(request: { noteId: string; name: string; input: unknown }): Promise<unknown>;
  action(request: { noteId: string; name: string; input: unknown; operationId: string }): Promise<unknown>;
}

const covers = (node: ConnectionNode, role: ConnectionRole) =>
  (role.queries ?? []).every(name => node.capabilities.queries.includes(name))
  && (role.actions ?? []).every(name => node.capabilities.actions.includes(name))
  && (role.events ?? []).every(name => node.capabilities.events.includes(name));

/** Runs the handler for one event. A script error is thrown; the host hands it to the Agent. */
export async function runConnection(definition: unknown, event: ConnectionEvent, api: ConnectionApi): Promise<ConnectionResult> {
  if (!definition || typeof definition !== 'object' || !(definitionKey in definition)) throw new Error('connection.ts must `export default defineConnection(...)`');
  const { roles, on } = definition as unknown as ConnectionDefinition<Record<string, ConnectionRole>>;
  const nodes = await api.describe();
  const origin = nodes.find(node => node.noteId === event.noteId);
  const candidates = Object.entries(on).filter(([key]) => {
    const dot = key.indexOf('.');
    return key.slice(dot + 1) === event.name && Boolean(roles[key.slice(0, dot)]);
  });
  if (!candidates.length) return handoff();
  const matched = origin
    ? candidates.filter(([key]) => covers(origin, roles[key.slice(0, key.indexOf('.'))]!))
    : [];
  if (!origin || matched.length === 0) {
    const firstRole = candidates[0]![0].slice(0, candidates[0]![0].indexOf('.'));
    return handoff(`The note that sent ${event.name} does not offer what role "${firstRole}" needs`);
  }
  if (matched.length > 1) {
    return handoff(`Multiple roles match the note that sent ${event.name}; disambiguate role capabilities`);
  }
  const [key, handler] = matched[0]! as [string, ConnectionHandler<Record<string, ConnectionRole>>];
  const source = key.slice(0, key.indexOf('.'));
  const assigned = new Map<string, ConnectionNode>();
  assigned.set(source, origin);
  for (const [name, role] of Object.entries(roles)) {
    if (assigned.has(name)) continue;
    const taken = new Set([...assigned.values()].map(node => node.noteId));
    const matches = nodes.filter(node => !taken.has(node.noteId) && covers(node, role));
    if (matches.length !== 1) return handoff(matches.length ? `Role "${name}" matches ${matches.length} notes; the Agent should choose` : `No note in this connection offers what role "${name}" needs`);
    assigned.set(name, matches[0]!);
  }
  const used = new Map<string, number>();
  const clients = Object.fromEntries([...assigned].map(([name, node]) => {
    const role = roles[name]!;
    const query = Object.fromEntries((role.queries ?? []).map(op => [op, (input: unknown = {}) => api.query({ noteId: node.noteId, name: op, input })]));
    const action = Object.fromEntries((role.actions ?? []).map(op => [op, (input: unknown = {}, options: { key?: string } = {}) => {
      const base = `${event.id}:${name}.${op}${options.key ? `:${options.key}` : ''}`;
      const count = (used.get(base) ?? 0) + 1;
      used.set(base, count);
      return api.action({ noteId: node.noteId, name: op, input, operationId: count === 1 ? base : `${base}#${count}` });
    }]));
    return [name, Object.freeze({ noteId: node.noteId, name: node.name, query: Object.freeze(query), action: Object.freeze(action) })];
  }));
  const state: ConnectionContext['state'] = {
    read: () => { if (!api.state) throw new Error('Connection state is unavailable'); return api.state.read(); },
    update: (value, options = {}) => {
      if (!api.state) throw new Error('Connection state is unavailable');
      const base = `${event.id}:state${options.key ? `:${options.key}` : ''}`;
      const count = (used.get(base) ?? 0) + 1;
      used.set(base, count);
      return api.state.update({ ...value, operationId: count === 1 ? base : `${base}#${count}` });
    },
  };
  const decideFn: ConnectionContext['decide'] = async <const T extends string = string>(request: DecideRequest<T>, options: { key?: string } = {}): Promise<DecideResult<T>> => {
    if (!api.decide) {
      const answers = Object.fromEntries(request.items.map(item => {
        const first = typeof item.choices[0] === 'string' ? item.choices[0] : item.choices[0]!.value;
        return [item.id, { choice: (item.fallback ?? first) as T, confidence: 0 }];
      }));
      return { answers, backend: 'degraded', degraded: true };
    }
    const base = `${event.id}:decide${options.key ? `:${options.key}` : ''}`;
    const count = (used.get(base) ?? 0) + 1;
    used.set(base, count);
    return api.decide({ ...(request as unknown as DecideRequest<string>), operationId: count === 1 ? base : `${base}#${count}` }) as Promise<DecideResult<T>>;
  };
  const result = await handler(event, clients as never, Object.freeze({ state: Object.freeze(state), decide: decideFn }));
  return result ?? done();
}

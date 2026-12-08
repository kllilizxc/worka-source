import type { JsonObject, JsonValue } from './types';

export type ExecutionKind = 'query' | 'mutation' | 'action';
export type NativeScalar = string | number | boolean | null;
/** A serializable plan. Budgets are owned by the host, not the note. */
export interface NativePageOptions {
  where?: Readonly<Record<string, NativeScalar>>;
  orderBy?: Readonly<Record<string, 'asc' | 'desc'>>;
  select?: readonly string[];
  cursor?: string;
}
export interface NativePage<T = JsonObject> { items: T[]; revision: string; next?: string }
export interface NativeDataReader {
  get(collection: string, id: string): Promise<JsonObject | null>;
  page(collection: string, options?: NativePageOptions): Promise<NativePage>;
  count(collection: string, options?: Pick<NativePageOptions, 'where'>): Promise<number>;
  getConfig(): Promise<JsonObject>;
}
/** All methods are scoped to one host-owned transaction and note. */
export interface NativeDataHost extends NativeDataReader {
  insert(collection: string, value: JsonObject): Promise<string>;
  put(collection: string, id: string, value: JsonObject): Promise<void>;
  patch(collection: string, id: string, value: JsonObject): Promise<void>;
  delete(collection: string, id: string): Promise<void>;
  patchConfig(value: JsonObject): Promise<void>;
}
export interface OperationTarget { kind: ExecutionKind; name: string }
export interface NativeInvokeRequest { kind: 'query' | 'mutation'; name: string; input: JsonValue }
export interface NativeScheduleRequest {
  target: { kind: 'mutation' | 'action'; name: string };
  input: JsonValue;
  timing: { afterMs: number } | { at: number };
}
/** The worker supplies these fields; author contexts expose only allowed methods. */
export interface NativeExecutionContext {
  executionKind?: ExecutionKind;
  data?: NativeDataReader | NativeDataHost;
  invoke?(request: NativeInvokeRequest): Promise<JsonValue>;
  jobs?: import('./managed-tasks').NativeJobsHost;
  decide?(request: import('./decide-types').DecideRequest<string>): Promise<import('./decide-types').DecideResult<string>>;
  schedule?(request: NativeScheduleRequest): Promise<string>;
}

import { z } from 'zod';
import type { AgentRunRequest, AgentResult } from './types';
import type { AnyOperation, InputOf } from './capabilities';

/** One accepted durable intent, not the result of its eventual execution. */
export interface ManagedTaskRef { id: string; status: 'queued' }
/** Reuse this schema as the input of the registered completion operation. */
export const agentCompletionInput = /* @__PURE__ */ (() => z.strictObject({
  taskId: z.string().min(1),
  requestId: z.string().optional(),
  delegationId: z.string().optional(),
  result: z.strictObject({
    runId: z.string().min(1),
    status: z.enum(['queued', 'running', 'completed', 'failed', 'cancelled', 'needs-input', 'unknown']),
    value: z.json().optional(), text: z.string().optional(), error: z.string().optional(),
    interrupted: z.boolean().optional(), detail: z.string().optional(),
    detailNextOffset: z.number().int().nonnegative().optional(),
    detailTruncated: z.boolean().optional(), detailExpired: z.boolean().optional(),
  }),
}))();
export type AgentCompletion = z.output<typeof agentCompletionInput>;
export interface ManagedTaskSnapshot {
  id:string; status: AgentCompletion['result']['status']; result?:AgentCompletion['result'];
  /** Present only after the completion operation has settled. Agent completion alone is insufficient. */
  outcome?: {status:'completed'|'failed'; error?:string};
}
export type InferenceRequest = Pick<AgentRunRequest, "prompt" | "requestId" | "noteId" | "locale">;
export interface NoteJobs {
  infer<R extends AnyOperation<'mutation' | 'action'>>(request: InferenceRequest,
    options: { onComplete: R & (AgentCompletion extends InputOf<R> ? unknown : never); title?: string; dedupeKey?: string; cooldownMs?: number; output?: z.ZodType }): Promise<ManagedTaskRef>;
  result(taskId:string):Promise<ManagedTaskSnapshot>;
  cancel(taskId:string):Promise<void>;
  runAgent<R extends AnyOperation<'mutation' | 'action'>>(request: AgentRunRequest,
    options: { onComplete: R & (AgentCompletion extends InputOf<R> ? unknown : never); title?: string; dedupeKey?: string; cooldownMs?: number; output?: z.ZodType }): Promise<ManagedTaskRef>;
}
export interface NativeAgentTaskRequest {
  /** Omitted for a full agent; inference never creates a session or grants tools. */
  mode?: 'infer';
  title?: string;
  request: AgentRunRequest;
  onComplete: { kind: 'mutation' | 'action'; name: string };
  dedupeKey?: string;
  cooldownMs?: number;
  output?: import('./contracts').JsonSchema;
}
export interface NativeJobsHost { infer(request: NativeAgentTaskRequest): Promise<ManagedTaskRef>; result(taskId:string):Promise<ManagedTaskSnapshot>; cancel(taskId:string):Promise<void>; runAgent(request: NativeAgentTaskRequest): Promise<ManagedTaskRef> }
/** Reading a task never keeps a note worker waiting for it to finish. */
export interface AgentTaskReader { result<T = import('./types').JsonValue>(runId: string): Promise<AgentResult<T>> }

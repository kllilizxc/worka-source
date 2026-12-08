import { spawn } from 'node:child_process';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import type { SkillConnectionBindings } from './skill-connection-bindings';
import type { ConnectionState } from '../sdk/runtime/src/connection';
import type { ConnectionNode, ConnectionResult } from '@dsh-workbench/runtime/connection';
import type { JsonValue } from './core/types';
import type { SkillConnectionCalls } from './skill-connection-calls';
import type { SkillScriptCall } from './skill-connection-coordinator';
import type { SkillConnectionRegistry } from './skill-connection-model';
import type { SkillConnectionSources } from './skill-connection-source';
import type { SkillNodeEvent } from './skill-events';
import { RpcPeer, createLineRpcTransport } from './runtime/rpc';
import type { ProcessReadable, ProcessWritable } from './runtime/types';

/** The script a connection's workspace may define; absent means "Agent only". */
export const CONNECTION_SCRIPT = 'connection.ts';

export interface ConnectionScriptRun {
  path: string;
  result: ConnectionResult;
  calls: SkillScriptCall[];
}
export class ConnectionScriptError extends Error {
  constructor(message: string, readonly path: string, readonly calls: SkillScriptCall[], options?: { cause?: unknown }) { super(message, options); }
}

const plain = (value: unknown): JsonValue => value === undefined ? null : JSON.parse(JSON.stringify(value)) as JsonValue;
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

/**
 * Runs a connection's typed script for one member event before the Agent is
 * involved. Every read and write goes through the same public interfaces and durable
 * write receipts as the Agent's own connection calls.
 */
export class ConnectionScripts {
  constructor(
    private readonly registry: Pick<SkillConnectionRegistry, 'get'>,
    private readonly calls: Pick<SkillConnectionCalls, 'query' | 'action'>,
    private readonly sources: Pick<SkillConnectionSources, 'ensureWorkspace'> & Partial<Pick<SkillConnectionSources, 'resolveNoteId'>>,
    private readonly worker: { command: string; entry: string; timeoutMs?: number },
    private readonly state?: Pick<SkillConnectionBindings, 'readState' | 'updateState'>,
    private readonly sdkDecisions?: Pick<import('./sdk-decide').SdkDecisionService, 'evaluate'>,
  ) {}

  async find(connectionId: string): Promise<string | undefined> {
    const path = join(await this.sources.ensureWorkspace(connectionId), CONNECTION_SCRIPT);
    try { await lstat(path); return path; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
  }

  async run(input: { connectionId: string; connectionRevision?: string; path: string; event: SkillNodeEvent }): Promise<ConnectionScriptRun> {
    const info = await lstat(input.path);
    if (!info.isFile() || info.isSymbolicLink()) throw new Error('connection.ts 必须是工作目录中的普通文件');
    const calls: SkillScriptCall[] = [];
    const child = spawn(this.worker.command, [this.worker.entry, input.path], { cwd: join(input.path, '..'), stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, NODE_ENV: process.env.NODE_ENV ?? 'production' } });
    let stderr = '';
    child.stderr.on('data', chunk => { stderr = (stderr + String(chunk)).slice(-4000); });
    const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
    const exited = new Promise<never>((_, reject) => {
      child.once('error', reject);
      child.once('exit', code => reject(new Error(`connection.ts stopped (exit ${code})${stderr ? `: ${stderr.trim()}` : ''}`)));
    });
    exited.catch(() => undefined);
    const peer = new RpcPeer(createLineRpcTransport(child.stdout as unknown as ProcessReadable, child.stdin as unknown as ProcessWritable));
    const accepted = new Set<Promise<unknown>>();
    const record = <T>(method: SkillScriptCall['method'], params: unknown, run: () => Promise<T>): Promise<T> => {
      const work = (async () => {
        const call: SkillScriptCall = { method, input: plain(params) };
        calls.push(call);
        try { const result = await run(); call.result = plain(result); return result; }
        catch (error) { call.error = message(error); throw error; }
      })();
      accepted.add(work);
      void work.then(() => accepted.delete(work), () => accepted.delete(work));
      return work;
    };
    peer.setRequestHandler(async (method, params) => {
      const request = params as { noteId: string; name: string; input: JsonValue; operationId?: string };
      if (method === 'state.read') return record('state.read', {}, () => {
        if (!this.state) throw new Error('Connection state is unavailable');
        return this.state.readState(input.connectionId);
      });
      if (method === 'state.update') return record('state.update', params, () => {
        if (!this.state) throw new Error('Connection state is unavailable');
        const state = params as ConnectionState & { operationId: string };
        if (typeof state.operationId !== 'string' || !state.operationId.trim()) throw new Error('状态写入需要稳定操作 ID');
        return this.state.updateState({ ...state, connectionId: input.connectionId, operationId: `script:${state.operationId}` },
          { kind: 'script', eventId: input.event.id, connectionRevision: input.connectionRevision });
      });
      if (method === 'decide') return record('decide', params, async () => {
        const decideReq = params as import('../sdk/runtime/src/decide-types').DecideRequest<string> & { operationId?: string };
        if (!this.sdkDecisions) {
          const answers = Object.fromEntries((decideReq.items ?? []).map(item => {
            const first = typeof item.choices[0] === 'string' ? item.choices[0] : item.choices[0]!.value;
            return [item.id, { choice: item.fallback ?? first, confidence: 0 }];
          }));
          return { answers, backend: 'degraded' as const, degraded: true };
        }
        return this.sdkDecisions.evaluate(decideReq, {
          scopeKey: `connection:${input.connectionId}`,
          ...(decideReq.operationId ? { operationId: `script:${decideReq.operationId}` } : {}),
        });
      });
      if (method === 'describe') return record('describe', {}, () => this.describe(input.connectionId));
      if (method === 'query') return record('query', request, () => this.calls.query({ connectionId: input.connectionId, noteId: request.noteId, name: request.name, input: request.input ?? {}, sourceEventId:input.event.id }));
      if (method === 'action') return record('action', request, () => this.calls.action({ connectionId: input.connectionId, ...(input.connectionRevision ? { connectionRevision: input.connectionRevision } : {}),
        noteId: request.noteId, name: request.name, input: request.input ?? {}, operationId: `script:${request.operationId}`, sourceEventId: input.event.id }));
      throw new Error(`Unknown connection call: ${method}`);
    });
    try {
      const event = { id: input.event.id, noteId: input.event.noteId, name: input.event.name, payload: input.event.payload,
        ...(input.event.objectId ? { objectId: input.event.objectId } : {}), ...(input.event.objectRevision ? { objectRevision: input.event.objectRevision } : {}) };
      const result = await Promise.race([peer.request<ConnectionResult>('run', { event }, { timeoutMs: this.worker.timeoutMs ?? 60_000 }), exited]);
      return { path: input.path, result, calls };
    } catch (error) {
      throw new ConnectionScriptError(message(error), input.path, calls, { cause: error });
    } finally {
      await peer.close().catch(() => undefined);
      // A worker deadline revokes new calls, not already accepted effects. Keep
      // their dependencies alive until settlement; an uncooperative adapter may
      // keep this connection's admission lane (and host shutdown) waiting.
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await Promise.all([closed, Promise.allSettled(accepted)]);
    }
  }

  private async describe(connectionId: string): Promise<ConnectionNode[]> {
    const relation = await this.registry.get(connectionId);
    return relation.nodes.filter(node => !node.unavailable).map(node => ({ noteId: node.noteId, name: node.name,
      capabilities: { queries: node.available.queries.map(item => item.name), actions: node.available.actions.map(item => item.name), events: node.available.events.map(item => item.name) } }));
  }
}

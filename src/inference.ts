import { generationLocale, generationLanguageInstruction } from './generation-locale';
import { workaSource } from './message-source';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createSystemMessage, createUserMessage, ReasoningEffortId, type ConfigureCall, type LlmRuntime, type TokenUsage, type ToolSchema } from '@deepseek-ai/dsh-llm';
import type { ModelSelection } from '@deepseek-ai/dsh-api-session-controller';
import { isRelayProvider } from './relay-providers';
import type { CoreStore } from './core/store';
import type { ScheduleModel } from './core/types';
import { ExecutionAdmission } from './execution/serial-lanes';
import { ExecutionCancellation } from './execution/cancellation';
import { admitExecution, errorCode, inferenceExecutionId } from './execution/receipts';
import { splitCachedInput } from './token-usage';

export type { ModelSelection };
export interface InferenceCaller { kind?: 'user' | 'agent' | 'schedule' | 'action'; noteId?: string; sessionId?: string; locale?: string; scheduleModel?: ScheduleModel }
export interface InferenceInput { prompt: string; requestId?: string; noteId?: string; locale?: string; structuredOutput?: boolean }
export interface InferenceHost {
  readonly executions: Pick<CoreStore, 'getExecutionMeta' | 'getExecutionReceipt' | 'saveExecution' | 'updateExecution'>;
  noteModel(noteId: string): Promise<ModelSelection | undefined>;
  defaultModel(): ModelSelection;
  sessionLocale?(sessionId: string): Promise<string | undefined>;
  complete(model: ModelSelection, prompt: string, signal: AbortSignal, locale?: string, onUsage?: (usage: TokenUsage) => void, options?: CompleteOptions): Promise<string>;
  /** Publish a read-only work handle for existing run-result waiters. Inference owns its lifetime. */
  observe(id: string, work: Promise<void>): void;
  onError(error: unknown): void;
}

const LEAN_CODEX_AUXILIARY_FEATURES = [
  'shell_tool', 'unified_exec', 'code_mode', 'code_mode_only', 'code_mode_host', 'multi_agent', 'multi_agent_v2',
  'apps', 'plugins', 'remote_plugin', 'browser_use', 'browser_use_external', 'browser_annotation_api',
  'browser_use_full_cdp_access', 'computer_use', 'in_app_browser', 'in_app_local_automation', 'image_generation',
  'view_image', 'sleep_tool', 'skill_search', 'skill_mcp_dependency_install', 'workspace_dependencies',
  'request_permissions_tool', 'default_mode_request_user_input', 'goals', 'token_budget', 'standalone_web_search',
  'tool_suggest', 'mentions_v2', 'guardian_approval', 'cli_daybreak', 'in_app_chat', 'in_app_dictation', 'in_app_voice',
  'current_time_reminder', 'context_management', 'rollout_budget', 'responses_websockets', 'responses_websockets_v2',
] as const;

const patchedCodexAdapters = new WeakSet<object>();

export function normalizeCodexUsage(u: {
  inputTokens: number;
  outputTokens: number;
  totalTokens?: number;
  cachedInputTokens?: number;
  cacheWriteInputTokens?: number;
}): TokenUsage {
  return splitCachedInput({
    inputTokens: u.inputTokens,
    outputTokens: u.outputTokens,
    ...(Number.isFinite(u.cachedInputTokens) ? { cacheReadTokens: u.cachedInputTokens } : {}),
    ...(Number.isFinite(u.cacheWriteInputTokens) ? { cacheWriteTokens: u.cacheWriteInputTokens } : {}),
    ...(u.totalTokens === undefined ? {} : { totalTokens: u.totalTokens }),
  });
}

function ensureLeanCodexAuxiliary(llm: unknown) {
  const runtime = llm as {
    ctx?: { get?: (name: string) => { providers?: Map<string, { whenReady(): Promise<unknown>; request(method: string, params?: unknown, options?: unknown): Promise<any>; subscribeNotification(listener: (message: any) => void): () => void }> } | undefined };
    adapters?: Map<string, { adapter?: Record<string, any> }>;
  } | undefined;
  const terminal = runtime?.ctx?.get?.('relayTerminalProviders')?.providers?.get('codex-app-server');
  const adapter = runtime?.adapters?.get('relay-codex')?.adapter;
  if (!terminal || !adapter || typeof adapter.streamAuxiliary !== 'function' || patchedCodexAdapters.has(adapter)) return;
  patchedCodexAdapters.add(adapter);
  adapter.streamAuxiliary = async function* (options: any, purpose = options.purpose ?? 'inference') {
    options.signal?.throwIfAborted();
    await this.ready;
    options.signal?.throwIfAborted();
    const text = (options.messages ?? []).map((message: any) => {
      const body = (message?.content ?? []).filter((block: any) => block?.type === 'text').map((block: any) => block.text).join('\n');
      return body ? `${message.role ?? 'user'}: ${body}` : '';
    }).filter(Boolean).join('\n\n');
    if (!text) throw new Error(`Relay Codex adapter received no ${purpose} input`);
    const sessionId = String(options.sessionId ?? '');
    const cwd = this.agents?.get?.(sessionId)?.session?.header?.cwd ?? this.settings?.get?.(sessionId)?.cwd ?? process.cwd();
    const effective = await terminal.request('config/read', { cwd, includeLayers: false });
    const config: Record<string, unknown> = {
      'features.realtime_conversation': false,
      ...Object.fromEntries(LEAN_CODEX_AUXILIARY_FEATURES.map(feature => [`features.${feature}`, false])),
      'features.skip_host_skill_discovery': true,
      'features.omit_skill_descriptions': true,
      'cloud.skills.enabled': false,
      'skills.include_instructions': false,
      'tools.experimental_request_user_input.enabled': false,
      'tools.update_plan.enabled': false,
      'agents.max_depth': 0,
      'features.multi_agent_v2.usage_hint_enabled': false,
      'features.multi_agent_v2.root_agent_usage_hint_text': '',
      'features.multi_agent_v2.multi_agent_mode_hint_text': '',
      'features.multi_agent_v2.wait_agent_enabled': false,
      'features.multi_agent_v2.disable_native_tools': true,
      'features.multi_agent_v2.disable_direct_message': true,
      include_environment_context: false,
      include_environment_context_time: false,
      include_collaboration_mode_instructions: false,
      include_permissions_instructions: false,
      include_apps_instructions: false,
      web_search: 'disabled',
      mcp_servers: Object.fromEntries(Object.keys(effective?.config?.mcp_servers ?? {}).map(name => [name, { enabled: false }])),
      plugins: Object.fromEntries(Object.keys(effective?.config?.plugins ?? {}).map(name => [name, { enabled: false }])),
    };
    const devInstructions = `This is an isolated DSH ${purpose} request, not a user conversation turn. Return only the requested text transformation. Do not call tools, inspect files, modify state, ask questions, or continue any other task.`;
    const started = await terminal.request('thread/start', {
      cwd,
      model: options.model ?? null,
      modelProvider: null,
      config,
      approvalsReviewer: 'user',
      approvalPolicy: 'never',
      permissions: ':read-only',
      runtimeWorkspaceRoots: [],
      personality: null,
      ephemeral: true,
      baseInstructions: options.system ?? 'Follow the request accurately and concisely.',
      serviceName: 'relay_codex_auxiliary',
      threadSource: 'relay.codex.auxiliary',
      mockExperimentalField: null,
      experimentalRawEvents: false,
      dynamicTools: [],
      developerInstructions: devInstructions,
    });
    const threadId = started?.thread?.id;
    if (typeof threadId !== 'string' || !threadId) throw new Error('Codex auxiliary thread did not return a threadId');
    await terminal.request('thread/settings/update', {
      threadId,
      model: options.model ?? null,
      effort: options.reasoningEffort ?? null,
      multiAgentMode: 'explicitRequestOnly',
    });
    const queue: any[] = [];
    let waiter: (() => void) | undefined;
    const wake = () => { const fn = waiter; waiter = undefined; fn?.(); };
    const stopNotification = terminal.subscribeNotification((message: any) => {
      if ((message?.params?.threadId ?? message?.params?.thread?.id) === threadId) {
        queue.push(message);
        wake();
      }
    });
    const onAbort = () => wake();
    options.signal?.addEventListener('abort', onAbort, { once: true });
    let turnId: string | null = null;
    try {
      const turnResult = await terminal.request('turn/start', {
        threadId,
        clientUserMessageId: randomUUID(),
        input: [{ type: 'text', text, text_elements: [] }],
        cwd,
        approvalPolicy: 'never',
        approvalsReviewer: 'user',
        sandboxPolicy: null,
        permissions: ':read-only',
        runtimeWorkspaceRoots: [],
        model: options.model ?? null,
        effort: options.reasoningEffort ?? null,
        multiAgentMode: 'explicitRequestOnly',
        summary: 'none',
        personality: 'friendly',
        responsesapiClientMetadata: { workspace_kind: 'project' },
        outputSchema: null,
        collaborationMode: {
          mode: 'default',
          settings: {
            model: options.model ?? null,
            reasoning_effort: options.reasoningEffort ?? null,
            developer_instructions: devInstructions,
          },
        },
        attachments: [],
      }, { timeoutMs: 60_000 });
      turnId = turnResult?.turn?.id ?? null;
      let latestUsage: TokenUsage | undefined;
      let streamedText = '';
      let startedBlock = false;
      let completedTurn: any = null;
      while (!completedTurn) {
        options.signal?.throwIfAborted();
        if (!queue.length) {
          await new Promise<void>(resolve => { waiter = resolve; });
          options.signal?.throwIfAborted();
        }
        const message = queue.shift();
        if (!message) continue;
        const params = message.params ?? {};
        if (params.turnId && turnId && params.turnId !== turnId) continue;
        if (message.method === 'thread/tokenUsage/updated') {
          const u = params.tokenUsage?.last ?? params.tokenUsage?.total;
          if (u && Number.isFinite(u.inputTokens) && Number.isFinite(u.outputTokens)) latestUsage = normalizeCodexUsage(u);
          continue;
        }
        if (message.method === 'item/agentMessage/delta' && typeof params.delta === 'string' && params.delta) {
          if (!startedBlock) { startedBlock = true; yield { type: 'block-start', index: 0, blockType: 'text' }; }
          streamedText += params.delta;
          yield { type: 'text-delta', index: 0, text: params.delta };
          continue;
        }
        if (message.method === 'item/completed' && params.item?.type === 'agentMessage' && typeof params.item.text === 'string') {
          const itemText = params.item.text;
          if (itemText.length > streamedText.length && itemText.startsWith(streamedText)) {
            const remainder = itemText.slice(streamedText.length);
            if (!startedBlock) { startedBlock = true; yield { type: 'block-start', index: 0, blockType: 'text' }; }
            streamedText = itemText;
            yield { type: 'text-delta', index: 0, text: remainder };
          }
          continue;
        }
        if (message.method === 'turn/completed') {
          if (turnId && params.turn?.id && params.turn.id !== turnId) continue;
          for (const item of params.turn?.items ?? []) {
            if (item?.type === 'agentMessage' && typeof item.text === 'string' && item.text.length > streamedText.length && item.text.startsWith(streamedText)) {
              const remainder = item.text.slice(streamedText.length);
              if (!startedBlock) { startedBlock = true; yield { type: 'block-start', index: 0, blockType: 'text' }; }
              streamedText = item.text;
              yield { type: 'text-delta', index: 0, text: remainder };
            }
          }
          completedTurn = params.turn ?? { status: 'completed' };
          break;
        }
      }
      if (startedBlock) {
        yield { type: 'block-end', index: 0, block: { type: 'text', text: streamedText } };
      }
      if (latestUsage) {
        yield { type: 'usage', usage: latestUsage };
      }
      if (completedTurn?.status === 'failed') {
        yield {
          type: 'finish',
          reason: {
            kind: 'error',
            failure: { message: completedTurn.error?.message ?? `Codex ${purpose} failed`, code: 'CODEX_AUXILIARY_FAILED' },
          },
        };
      } else {
        yield { type: 'finish', reason: { kind: 'stop' } };
      }
    } catch (error) {
      if (options.signal?.aborted) {
        if (turnId) await terminal.request('turn/interrupt', { threadId, turnId }).catch(() => {});
        yield { type: 'finish', reason: { kind: 'cancelled', message: `Codex ${purpose} cancelled` } };
        return;
      }
      throw error;
    } finally {
      options.signal?.removeEventListener('abort', onAbort);
      stopNotification();
      await this.runtime?.releaseSession?.(threadId).catch(() => {});
    }
  };
}

export interface CompleteOptions {
  readonly configure?: ConfigureCall;
  readonly idleTimeoutMs?: number;
  readonly maxDurationMs?: number;
  readonly timeoutMessage?: string;
  readonly structuredOutput?: boolean;
  readonly system?: string;
  readonly tools?: readonly ToolSchema[];
}

export const lowEffortCallControls: ConfigureCall = (controls, model) => {
  const { reasoningEffort, ...rest } = controls;
  const efforts = model.reasoning?.efforts;
  if (!efforts?.length) return rest;
  if (model.provider === 'relay-codex' && model.reasoning?.defaultEffort === undefined && reasoningEffort === undefined) return rest;
  const effort = (efforts.find(item => item.id.toLowerCase() === 'low')
    ?? efforts.find(item => !['none', 'off', 'disabled', 'minimal'].includes(item.id.toLowerCase()))
    ?? efforts[0])?.id;
  return effort === undefined ? rest : { ...rest, reasoningEffort: effort };
};

/** One streamed completion with no history; throws unless the model stopped normally (or via declared tools). */
export async function complete(llm: Pick<LlmRuntime, 'prepareCall'>, model: ModelSelection, prompt: string, signal: AbortSignal, source: string, locale?: string, onUsage?: (usage: TokenUsage) => void, options?: CompleteOptions): Promise<string> {
  signal.throwIfAborted();
  const timeout = new AbortController();
  const timeoutError = () => new Error(options?.timeoutMessage ?? '推理超时，请稍后重试');
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  const resetIdle = () => {
    if (!options?.idleTimeoutMs) return;
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => timeout.abort(timeoutError()), options.idleTimeoutMs);
    idleTimer.unref?.();
  };
  let maxTimer: ReturnType<typeof setTimeout> | undefined;
  if (options?.maxDurationMs) {
    maxTimer = setTimeout(() => timeout.abort(timeoutError()), options.maxDurationMs);
    maxTimer.unref?.();
  }
  resetIdle();
  const callSignal = options?.idleTimeoutMs || options?.maxDurationMs ? AbortSignal.any([signal, timeout.signal]) : signal;
  const rethrowTimeout = () => {
    if (!signal.aborted && timeout.signal.aborted) {
      throw timeout.signal.reason instanceof Error ? timeout.signal.reason : timeoutError();
    }
  };
  try {
    const config = { provider: model.provider, model: model.model, ...(model.reasoningEffort ? { reasoningEffort: ReasoningEffortId(model.reasoningEffort) } : {}) };
    // The host can accept work before its Relay adapter finishes registering after
    // a restart. Wait briefly for that specific local readiness race, without
    // issuing or retrying a provider request. Shutdown still cancels the wait.
    const deadline = performance.now() + 15_000;
    let call: Awaited<ReturnType<typeof llm.prepareCall>>;
    const configure = options?.configure ?? (options?.structuredOutput && !model.reasoningEffort ? lowEffortCallControls : undefined);
    for (;;) {
      if (model.provider === 'relay-codex') ensureLeanCodexAuxiliary(llm);
      try { call = configure ? await llm.prepareCall(config, callSignal, configure) : await llm.prepareCall(config, callSignal); break; }
      catch (error) {
        rethrowTimeout();
        if (model.provider !== 'relay-codex' || (error as {code?:unknown})?.code !== 'NO_ADAPTER' || performance.now() >= deadline) throw error;
        await delay(250, undefined, {signal: callSignal});
      }
    }
    resetIdle();
    const instruction = options?.structuredOutput ? '' : generationLanguageInstruction(locale);
    const effectiveTools = !isRelayProvider(model.provider) && options?.tools?.length ? [...options.tools] : [];
    const toolCalls: Array<{ name: string; arguments: string }> = [];
    let text = '', completed = false;
    // Standalone text transformations do not need an agent's large default
    // coding instructions. Relay passes this short base instruction through to
    // its ephemeral, tool-free request instead of loading the Codex agent prompt.
    const systemPrompt = options?.system?.trim() || 'Follow the request accurately and concisely.';
    for await (const chunk of call.stream({ ...call.config, signal: callSignal, system: systemPrompt, tools: effectiveTools, messages: [...(instruction ? [createSystemMessage(instruction)] : []), createUserMessage({ source: workaSource(source), content: [{ type: 'text', text: prompt }] })] })) {
      resetIdle();
      if (chunk.type === 'text-delta') text += chunk.text;
      if (effectiveTools.length > 0 && chunk.type === 'block-end' && chunk.block.type === 'tool-call') {
        toolCalls.push({ name: chunk.block.name, arguments: chunk.block.arguments });
      }
      if (chunk.type === 'usage') onUsage?.(chunk.usage);
      if (chunk.type === 'finish') {
        const stoppedWithTools = effectiveTools.length > 0 && chunk.reason.kind === 'tool-calls' && toolCalls.length > 0;
        if (chunk.reason.kind !== 'stop' && !stoppedWithTools) {
          rethrowTimeout();
          throw new Error('推理未完成：' + chunk.reason.kind + ('failure' in chunk.reason && chunk.reason.failure?.message ? ' · ' + chunk.reason.failure.message : ''));
        }
        completed = true;
      }
    }
    rethrowTimeout();
    signal.throwIfAborted();
    if (!completed) throw new Error('推理流未完成');
    if (toolCalls.length > 0) {
      const calls = toolCalls.map(tc => {
        const parsed = JSON.parse(tc.arguments || '{}');
        const obj = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
        if (tc.name === 'workbench' && typeof obj.method === 'string') {
          const input = obj.input && typeof obj.input === 'object' && !Array.isArray(obj.input) ? obj.input : {};
          return { method: obj.method, input };
        }
        return { method: tc.name, input: obj };
      });
      return JSON.stringify({ calls });
    }
    return text;
  } catch (error) {
    rethrowTimeout();
    throw error;
  } finally {
    clearTimeout(idleTimer);
    clearTimeout(maxTimer);
  }
}

/** Durable one-shot model calls. No agent, session, history, tools, or application-service access. */
export class Inference {
  private readonly admissions = new ExecutionAdmission('推理服务正在关闭');
  private readonly active = new Map<string, { cancellation: ExecutionCancellation; work: Promise<void> }>();
  private closing?: Promise<void>;
  constructor(private readonly host: InferenceHost) {}

  run(input: InferenceInput, caller: InferenceCaller) {
    return this.admissions.enqueue('inference', () => this.admit(input, caller));
  }

  private async admit(input: InferenceInput, caller: InferenceCaller) {
    if (!input.prompt?.trim()) throw new Error('推理需要 prompt');
    const locale = generationLocale(input.locale ?? caller.locale ?? (caller.sessionId ? await this.host.sessionLocale?.(caller.sessionId) : undefined));
    const id = inferenceExecutionId(input.requestId ?? randomUUID());
    const noteId = input.noteId ?? caller.noteId;
    const noteModel = noteId ? await this.host.noteModel(noteId) : undefined;
    const model = caller.scheduleModel ?? noteModel ?? this.host.defaultModel();
    const identity = createHash('sha256').update(JSON.stringify({ prompt: input.prompt, noteId, model })).digest('hex');
    const prior = await this.host.executions.getExecutionMeta(id);
    // Preserve the identity of existing pre-refactor rows. New receipts also
    // include model identity in their input hash, surviving metadata retention.
    if (prior) {
      if (prior.value.externalId !== identity) throw new Error('推理请求 ID 已用于其他输入');
      return { id, status: prior.value.status };
    }
    try {
      const admission = await admitExecution(this.host.executions, {
        id, kind: 'agent', externalId: identity, status: 'running', noteId, startedAt: Date.now(),
        input: { content: input.prompt, identity, ...(caller.kind === 'agent' && caller.sessionId ? {creatorSessionId:caller.sessionId} : {}), ...(locale ? { locale } : {}) }, modelSelection: { ...model },
      });
      if (!admission.admitted) return { id, status: admission.status };
    } catch (error) {
      if (errorCode(error) === 'execution-id-reuse') throw new Error('推理请求 ID 已用于其他输入');
      throw error;
    }
    const cancellation = new ExecutionCancellation();
    if (this.closing) cancellation.cancel('host-shutdown');
    // Register ownership before the provider can begin or a close/cancel can race it.
    const work = Promise.resolve().then(async () => {
      let usage: TokenUsage | undefined;
      try {
        if (!cancellation.enter()) cancellation.signal.throwIfAborted();
        const text = await this.host.complete(model, input.prompt, cancellation.signal, locale, value => { usage = value; }, input.structuredOutput ? { structuredOutput: true } : undefined);
        await cancellation.settle();
        await this.host.executions.updateExecution(id, { status: 'completed', result: { text, ...(usage ? { usage: { ...usage } } : {}) }, finishedAt: Date.now() });
      } catch (error) {
        await cancellation.settle();
        const interrupted = cancellation.signal.reason === 'host-shutdown';
        await this.host.executions.updateExecution(id, {
          status: cancellation.signal.aborted && !interrupted ? 'cancelled' : 'failed',
          ...(usage ? { result: { usage: { ...usage } } } : {}),
          ...(interrupted ? { hostInterrupted: true } : {}), error: String(error), finishedAt: Date.now(),
        });
      }
    }).finally(() => { this.active.delete(id); });
    this.active.set(id, { cancellation, work });
    this.host.observe(id, work);
    void work.catch(error => this.host.onError(error));
    return { id, status: 'running' };
  }

  stop(id: string): boolean { return this.active.get(id)?.cancellation.cancel() ?? false; }

  async reconcile(id: string) {
    if (!id.startsWith('inference:')) throw new Error('不是推理执行');
    const row = await this.host.executions.getExecutionMeta(id);
    if (!row) throw new Error('找不到执行');
    if (this.active.has(id) || !['accepted', 'started', 'running', 'cancel-requested'].includes(row.value.status)) return row;
    return this.host.executions.updateExecution(id, { status: 'failed', hostInterrupted: true, error: '宿主重启中断推理，请重试', finishedAt: Date.now() });
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.admissions.close();
    return this.closing = (async () => {
      await this.admissions.drain();
      for (const run of this.active.values()) run.cancellation.cancel('host-shutdown');
      await Promise.allSettled([...this.active.values()].map(run => run.work));
    })();
  }
}

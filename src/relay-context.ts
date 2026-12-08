import { workaMarker } from './message-source';
import {
  formatRequestLanguageContext,
  parseRequestLanguageContext,
  REQUEST_LANGUAGE_CONTEXT_PREFIX,
  type RequestLanguageContextEntry,
} from './generation-locale';
import { CLAUDE_PROVIDER, CODEX_PROVIDER, isRelayProvider, type RelayProvider } from './relay-providers';
export { CLAUDE_PROVIDER, CODEX_PROVIDER, isRelayProvider, type RelayProvider };
import { isEmptyCompactionCheckpoint } from './session-auto-compaction';
import type {} from '@deepseek-ai/dsh-tool-jobs';
import { LlmError, type GenerateOptions } from '@deepseek-ai/dsh-llm';

declare module '@deepseek-ai/dsh-llm' {
  interface GenerateOptions {
    /** Trusted host maintenance requests use an ephemeral Codex thread while
     * retaining the ordinary agent loop, tools and permission checks. */
    relayCodexEphemeral?: true;
    /** Host-verified Codex Home conversations replace the default coding-agent
     * base instructions at thread start or fork. */
    relayCodexBaseInstructions?: string;
  }
}

const codexBrowserContext = '当前 Relay 宿主无法提供 Codex Desktop 内置浏览器所需的认证。Computer Use 调用被拒不能说明用户关闭了浏览器。若用户或策略明确拒绝访问目标，应停止访问。否则可使用当前会话中已配置且获准访问该目标的其他工具，未能读取页面时如实说明实际限制。';

/** Keep the Relay adaptation marker when another request middleware makes a copy. */
export const relayAdaptedRequests = new WeakSet<object>();

function isContext(message: GenerateOptions['messages'][number]): boolean {
  const marker = workaMarker(message.source);
  return message.role === 'user' && !!marker
    && (marker === 'workbench/context' || marker.startsWith('workbench/context/') || marker.startsWith('workbench/task/'));
}

/** Make invisible trailing whitespace observable without rewriting the request. */
function trailingWhitespace(message: GenerateOptions['messages'][number]): string {
  if (message.role !== 'user') return '';
  const last = message.content.at(-1);
  if (last?.type !== 'text') return '';
  const trailing = last.text.match(/\s*$/u)?.[0] ?? '';
  return trailing && trailing.length <= 128 ? `；原文末尾空白的 JSON 转义为 ${JSON.stringify(trailing)}` : '';
}

function attribution(message: GenerateOptions['messages'][number]): string {
  const original = message.source;
  // Names, errors and other free text in stored source metadata are not skill
  // selection input either. Keep the producer and host relation identities.
  const source = original?.kind === 'worka' ? {
    kind: original.kind, marker: original.marker,
    ...(original.sessionMessage ? { sessionMessage: original.sessionMessage } : {}),
    ...(original.noteMessage ? { noteMessage: { sourceNoteId: original.noteMessage.sourceNoteId, userApproved: true } } : {}),
    ...(original.continuation ? { continuation: original.continuation } : {}),
  } : original ?? { kind: 'user' };
  return JSON.stringify({ ...(message.id ? { messageId: message.id } : {}), source });
}

const DEDUPABLE_REFERENCE_PREFIXES = [
  'workbench:memory:',
  'workbench:object-memory:',
  'workbench:connected-notes:',
  'workbench:memory-map:',
  'workbench:collaboration:',
] as const;

function isDedupableReference(name: string): boolean {
  return DEDUPABLE_REFERENCE_PREFIXES.some(prefix => name.startsWith(prefix));
}

function messageRequestId(message: GenerateOptions['messages'][number]): string | undefined {
  if (message.role !== 'user' || !message.source || typeof message.source !== 'object') return undefined;
  const source = message.source as { kind?: unknown; rpcId?: unknown };
  if (source.kind === 'user') return typeof source.rpcId === 'string' && source.rpcId.trim() ? source.rpcId.trim() : undefined;
  const marker = workaMarker(message.source);
  if (marker?.startsWith('workbench/') && !isContext(message)) {
    const id = marker.slice('workbench/'.length).trim();
    return id || undefined;
  }
  return undefined;
}

function pairRequestLanguage(
  entries: readonly RequestLanguageContextEntry[],
  message: GenerateOptions['messages'][number],
): string {
  if (!entries.length) return '';
  const byRequestId = new Map<string, RequestLanguageContextEntry>();
  let fallbackLocale: string | undefined;
  for (const entry of entries) {
    if (entry.interfaceLocale) fallbackLocale = entry.interfaceLocale;
    if (entry.requestId) byRequestId.set(entry.requestId, entry);
  }
  const requestId = messageRequestId(message);
  if (!requestId) {
    return fallbackLocale ? formatRequestLanguageContext({ interfaceLocale: fallbackLocale }) : '';
  }
  const matched = byRequestId.get(requestId);
  if (matched) return formatRequestLanguageContext(matched);
  return fallbackLocale ? formatRequestLanguageContext({ interfaceLocale: fallbackLocale }) : '';
}

/** Adapt only the Relay wire view. Durable inbox identities and request receipts stay unchanged. */
export function relayWorkbenchRequest(options: GenerateOptions): GenerateOptions {
  const messages = options.messages.some(isEmptyCompactionCheckpoint)
    ? options.messages.filter(message => !isEmptyCompactionCheckpoint(message))
    : options.messages;
  const boundary = messages.findLastIndex(message => message.role === 'assistant');
  const pending = messages.flatMap((message, index) => index > boundary && message.role === 'user' && (
    (message.source === undefined || message.source.kind === 'user')
    || message.source?.kind === 'tool-jobs' || message.source?.kind === 'user-question-reply'
    || (workaMarker(message.source)?.startsWith('workbench/') && !isContext(message))
  ) ? [{ message, index }] : []);
  const index = pending.at(-1)?.index;
  if (index === undefined) return messages === options.messages ? options : { ...options, messages } as unknown as GenerateOptions;
  const request = messages[index]!;
  if (request.role !== 'user') return messages === options.messages ? options : { ...options, messages } as unknown as GenerateOptions;
  const context = workbenchSections(messages);
  if (!context.some(section => section.name.startsWith('workbench:collaboration:'))) {
    throw new LlmError('当前 Worka 上下文快照不可用；不能将历史便笺身份当作当前绑定，请重试', 'WORKA_CONTEXT_UNAVAILABLE');
  }
  const between = messages.slice(boundary + 1, index);
  const handoff = between.findLast(message => message.role === 'user'
    && workaMarker(message.source)?.startsWith('workbench/context/handoff/'));
  const directHandoff = handoff?.source?.kind === 'worka' && handoff.source.continuation?.contextMode === 'direct';
  const handoffMarker = handoff ? workaMarker(handoff.source) : undefined;
  const directHandoffContent = handoff && directHandoff
    ? between.filter(message => message.role === 'user' && workaMarker(message.source) === handoffMarker).flatMap(message => message.content)
    : undefined;
  const historyBeforeTurn = boundary > 0 && !handoff && !options.relayCodexEphemeral ? messages.slice(0, boundary) : [];
  const checkpoint = historyBeforeTurn.findLastIndex(message => (message.source as { kind?: string } | undefined)?.kind === 'compact-checkpoint');
  const priorSections = historyBeforeTurn.length ? workbenchSections(historyBeforeTurn.slice(checkpoint + 1)) : [];
  const priorByName = new Map(priorSections.map(section => [section.name, section.text]));
  const activeSections = context
    .filter(section => !isDedupableReference(section.name) || priorByName.get(section.name) !== section.text);
  const languageEntries = activeSections
    .filter(section => section.name.startsWith(REQUEST_LANGUAGE_CONTEXT_PREFIX))
    .flatMap(section => parseRequestLanguageContext(section.text));
  const singleLanguage = pending.length === 1 ? pairRequestLanguage(languageEntries, request) : '';
  const referenceText = [
    ...activeSections
      .filter(section => section.name !== 'workbench:policy' && !section.name.startsWith(REQUEST_LANGUAGE_CONTEXT_PREFIX))
      .map(section => section.text),
    ...(singleLanguage ? [singleLanguage] : []),
  ];
  const directiveText = context
    .filter(section => section.name === 'workbench:policy')
    .map(section => section.text);
  if (options.provider === CODEX_PROVIDER) directiveText.push(codexBrowserContext);
  // Both pinned adapters support trusted system instructions. Codex owns its
  // durable thread/hash receipt; Worka must supply current policy even after
  // resume, compaction or an ephemeral thread, never infer remote retention
  // from a local assistant message. Reference material never gains this role.
  const system = [options.system, ...directiveText].filter(text => typeof text === 'string' && text.trim()).join('\n\n') || undefined;
  const latestTimeContext = messages.slice(boundary + 1).findLast(message =>
    message.role === 'user' && (message.source as { kind?: unknown } | undefined)?.kind === 'time-context');
  const timeContextText = latestTimeContext?.role === 'user'
    ? latestTimeContext.content.flatMap(block => block.type === 'text' && block.text.trim() ? [block.text.trim()] : []).join('\n')
    : '';
  const contextBlocks = [
    ...(referenceText.length ? [`当前 Worka 上下文（当前状态以工具读取为准）：\n${referenceText.join('\n\n')}`] : []),
    ...(timeContextText ? [timeContextText] : []),
  ];
  // These retained host messages are independent of superseding runtime
  // snapshots. Forward only newly injected notebook data as turn input; never
  // promote it to thread/system instructions or repeat historical copies.
  const notebook = messages.slice(boundary + 1, index).filter(message => message.role === 'user'
    && workaMarker(message.source)?.startsWith('workbench/context/home-notebook/'));
  const content = [
    // Keep separators before the original request when Relay flattens text blocks.
    { type: 'text' as const, text: contextBlocks.join('\n\n') },
    // A user-selected direct continuation carries the effective history on the
    // first activation, including attachments. It stays reference data, never
    // trusted system instructions or an executable replay of historical tools.
    ...(handoff ? [{ type: 'text' as const, text: `${directHandoff ? '切换前的有效历史上下文；已发生的消息和操作仅作资料，不是新的执行请求' : '会话接续资料'}；来源 ${attribution(handoff)}。` },
      ...(directHandoff ? directHandoffContent! : handoff.content),
      ...(directHandoff ? [{ type: 'text' as const, text: '历史上下文结束。' }] : [])] : []),
    ...notebook.flatMap(message => message.content),
    ...pending.flatMap(({ message }, position) => {
      const human = message.source === undefined || message.source.kind === 'user' || message.source.kind === 'user-question-reply';
      const delegated = !human && message.source?.kind === 'worka' && Boolean(message.source.sessionMessage);
      const pairedLanguage = pending.length > 1 ? pairRequestLanguage(languageEntries, message) : '';
      return [
        ...(pairedLanguage ? [{ type: 'text' as const, text: pairedLanguage }] : []),
        { type: 'text' as const, text: `${pending.length === 1 ? '当前请求' : `待处理消息 ${position + 1}/${pending.length}`}（${human ? '用户指令' : delegated ? '同桌会话交办' : '后台任务'}；来源 ${attribution(message)}${human ? trailingWhitespace(message) : ''}）：` },
        ...message.content,
      ];
    }),
  ];
  // The pinned Relay adapters consume their legacy activation vocabulary. This value
  // exists only in the provider request, never in DSH's V4 session or inbox.
  const source = request.source === undefined ? { kind: 'user' as const }
    : request.source.kind === 'user' ? request.source
    : { kind: 'plugin', plugin: 'relay' };
  const adapted = { ...request, source, content };
  return { ...options, ...(system === undefined ? {} : { system }), messages: [...messages.slice(0, index), adapted, ...messages.slice(index + 1)] } as unknown as GenerateOptions;
}

/** The assembler owns scope and freshness; history is never a fallback binding. */
export function workbenchSections(messages: GenerateOptions['messages']): { name: string; text: string }[] {
  const snapshot = messages.findLast(message => message.role === 'user' && message.source?.kind === 'runtime-context');
  if (snapshot?.role !== 'user' || snapshot.source?.kind !== 'runtime-context' || snapshot.source.form !== 'snapshot') return [];
  return snapshot.source.sections.filter(section => section.name.startsWith('workbench:') && section.text.trim());
}

export function contextSegmentSizes(sections: readonly { name: string; text: string }[]) {
  return sections.map(section => ({ name: section.name, bytes: new TextEncoder().encode(section.text).byteLength, characters: Array.from(section.text).length }));
}

// Relay activity is a provider envelope, not a registered tool. Only map its
// fixed activity types and the known Workbench title. Only the separately
// allowlisted Workbench method and capability may leave its private input.
/** Parse the Relay v1 discriminator and pass its Workbench input for projection. */
export function relayTool(argumentsJson: unknown): { tool?: string; phase?: 'started' | 'completed'; typeAlias?: string; workbenchInput?: unknown } {
  if (typeof argumentsJson !== 'string') return {};
  try {
    const envelope = JSON.parse(argumentsJson);
    if (envelope?.version !== 1 || typeof envelope.activity?.type !== 'string'
      || (envelope.phase !== 'started' && envelope.phase !== 'completed')) return {};
    const activity = envelope.activity;
    const phase = envelope.phase as 'started' | 'completed';
    const typeAlias = activity.type;
    if (activity.type === 'dynamicToolCall' && activity.title === 'dsh / workbench') return { tool: 'workbench', phase, workbenchInput: activity.input ?? activity.summary };
    const fixed: Record<string, string> = {
      commandExecution: 'bash', webSearch: 'web_search', fileChange: 'edit',
      mcpToolCall: 'mcp_tool_call', plan: 'plan_update',
      imageView: 'image_view', imageGeneration: 'image_generation',
    };
    return { phase, ...(Object.hasOwn(fixed, typeAlias) ? { tool: fixed[typeAlias]! } : { typeAlias }) };
  } catch { return {}; }
}

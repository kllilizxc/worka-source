import { guidancePath } from './release-guidance';
/**
 * Tool feedback: what the environment tells the model about its last call.
 *
 * Facts, contracts and diagnostics accompany the result. Only agent callers
 * get them; the browser path is unchanged. A call with hints returns
 * `{ ok, data, hints }`, a failed call `{ ok: false, error, hints }`.
 */
import { describeProfile, type StateProfile } from './state-profile';
import { randomUUID } from 'node:crypto';
import type { Caller } from './application/contracts';
import { METHOD_USAGE } from './method-usage';
import { isInternalSchedule } from './view-projections';
import { isRpcMethod, validateRpcCall } from './rpc-methods';
import { WORKBENCH_ERROR_CODES } from './workbench-error-codes';
import { HttpError } from './http/status-error';
import { externalProposal } from './external-actions';

/** Explicit service operations; no dependency on the composition root. */
export interface FeedbackCapabilities {
  readonly core: import('./core/store').CoreStore;
  readonly dispatch: import('./application/contracts').ApplicationDispatch;
  readonly skillConnections: import('./skill-connection-model').SkillConnectionRegistry;
}

/** The native tool's JSON text is also the content persisted in session history. */
export function renderWorkbenchToolResult(value: unknown): import('@deepseek-ai/dsh-llm').ContentBlock[] {
  const text = JSON.stringify(value);
  if (text === undefined) throw new TypeError('workbench tool result is not lossless JSON');
  return [{ type: 'text', text }, ...(object(value) && Array.isArray(value.previewImages) ? value.previewImages.map(attachment => ({ type: 'image' as const, attachment })) : [])];
}

type Outcome = { result: unknown } | { error: unknown };

function object(value: unknown): value is Record<string, any> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const WECHAT_BOOTSTRAP_CODES = new Set([
  'wxkey_bootstrap_failed', 'wxkey_bootstrap_recovery_required', 'key_bootstrap_unverified',
  'key_preparation_required', 'key_config_invalid', 'key_config_exists', 'key_bootstrap_cancelled',
  'wxkey_host_capability_unavailable', 'runtime_incomplete', 'key_bootstrap_process_ambiguous', 'key_bootstrap_shadow_running',
  'key_bootstrap_shadow_unsafe', 'key_bootstrap_marker_invalid',
]);
const WECHAT_BOOTSTRAP_STAGES = new Set(['prepare', 'pending_check', 'key_check', 'process_snapshot', 'bootstrap',
  'spawn', 'stream_setup', 'wait', 'exit', 'config_validation', 'executor']);
const WECHAT_BOOTSTRAP_FAILURE_TYPES = new Set([
  'permission_denied', 'not_found', 'timeout', 'cancelled', 'host_rejected', 'nonzero_exit',
  'signal_exit', 'config_missing', 'config_invalid', 'preflight_failed', 'bootstrap_failed', 'unknown',
]);
const WECHAT_BOOTSTRAP_REASON_CODES = new Set([
  'runner_unavailable', 'request_invalid', 'provider_directory_changed', 'runtime_config_mismatch', 'runtime_receipt_invalid',
  'bootstrap_directory_changed', 'bootstrap_root_invalid', 'key_config_conflict',
  'wxkey_executable_invalid', 'wxkey_receipt_mismatch', 'shadow_path_mismatch', 'bootstrap_storage_invalid', 'permission_denied',
  'runtime_not_found', 'runner_timeout', 'host_rejected', 'spawn_failed', 'wait_failed', 'cancelled', 'nonzero_exit',
  'signal_exit', 'key_config_missing', 'key_config_invalid', 'prepare_failed', 'pending_check_failed', 'key_check_failed',
  'process_snapshot_failed', 'process_ownership_ambiguous', 'shadow_process_running', 'shadow_path_unsafe', 'bootstrap_failed',
  'key_config_exists', 'unknown',
]);
const WECHAT_BOOTSTRAP_SYSTEM_CODES = new Set(['EACCES', 'EPERM', 'ENOENT', 'ETIMEDOUT']);
const WECHAT_BOOTSTRAP_SIGNALS = new Set([
  'SIGABRT', 'SIGALRM', 'SIGBUS', 'SIGFPE', 'SIGHUP', 'SIGILL', 'SIGINT', 'SIGKILL', 'SIGPIPE',
  'SIGQUIT', 'SIGSEGV', 'SIGTERM', 'SIGTRAP', 'SIGUSR1', 'SIGUSR2',
]);

/** Preserve only the provider's fixed bootstrap facts across the generic tool error envelope. */
function safeWeChatBootstrapFailure(method: string, input: Record<string, unknown>, error: unknown) {
  if (method !== 'extension.invoke' || input.extension !== 'worka-wechat' || input.method !== 'initialize' || !object(error)
    || typeof error.wechatCode !== 'string' || !WECHAT_BOOTSTRAP_CODES.has(error.wechatCode) || error.phase !== 'bootstrap') return undefined;
  const result: { code: string; phase: 'bootstrap'; diagnostic?: Record<string, string | number | boolean> } = {
    code: error.wechatCode,
    phase: 'bootstrap',
  };
  const raw = error.diagnostic;
  if (!object(raw) || typeof raw.stage !== 'string' || !WECHAT_BOOTSTRAP_STAGES.has(raw.stage)
    || !(typeof raw.spawned === 'boolean' || raw.spawned === 'unknown')
    || typeof raw.failureType !== 'string' || !WECHAT_BOOTSTRAP_FAILURE_TYPES.has(raw.failureType)) return result;
  const diagnostic: Record<string, string | number | boolean> = {
    stage: raw.stage,
    spawned: raw.spawned,
    failureType: raw.failureType,
  };
  if (typeof raw.operationId === 'string' && /^[0-9a-f-]{36}$/i.test(raw.operationId)) diagnostic.operationId = raw.operationId;
  if (typeof raw.reasonCode === 'string' && WECHAT_BOOTSTRAP_REASON_CODES.has(raw.reasonCode)) diagnostic.reasonCode = raw.reasonCode;
  if (typeof raw.systemCode === 'string' && WECHAT_BOOTSTRAP_SYSTEM_CODES.has(raw.systemCode)) diagnostic.systemCode = raw.systemCode;
  if (Number.isSafeInteger(raw.exitCode) && (raw.exitCode as number) >= 0 && (raw.exitCode as number) <= 255) diagnostic.exitCode = raw.exitCode as number;
  if (typeof raw.signal === 'string' && WECHAT_BOOTSTRAP_SIGNALS.has(raw.signal)) diagnostic.signal = raw.signal;
  result.diagnostic = diagnostic;
  return result;
}

/** Calls that deliver something get a requestId, so a retry reuses the same delivery. */
export function prepareInput(method: string, input: Record<string, unknown>): { input: Record<string, unknown>; hints: string[] } {
  if ((method === 'action.invoke') && input.dryRun !== true && typeof input.requestId !== 'string') {
    const requestId = `agent-${randomUUID()}`;
    return { input: { ...input, requestId }, hints: [`已为这次调用生成 requestId ${requestId}；重试同一交付请复用它。`] };
  }
  return { input, hints: [] };
}

/** Draft previews report only fixture design; activation evidence is added after image delivery. */
function sampleCheckHint(result: unknown): string[] {
  const check = object(result) ? (object(result.check) ? result.check
    : typeof result.status === 'string' ? result : undefined) : undefined;
  if (!object(check)) return [];
  const sample = object(check.scenarios?.preview) ? check.scenarios.preview
    : object(check.scenarios?.live) ? undefined : check;
  if (!object(sample)) return ['视觉核验：没有独立的样例预览。'];
  if (sample.status === 'unchecked') return [`视觉核验：样例设计检查未完成：${sample.reason ?? '没有可用截图'}。`];
  const issues = Array.isArray(sample.issues) ? sample.issues.filter(item => typeof item === 'string') : [];
  return issues.length ? [`视觉核验：样例设计发现：${issues.join('；')}。这不代表已检查激活便笺。`]
    : ['视觉核验：物理与可用性检查通过；尚未检查激活便笺。启用前请对照预览图做看图自审：1) 3 秒内能否一眼抓住唯一主角或核心结论；2) 大屏阅读行宽是否舒展、有无框套框局促感；3) 重复同类项是否已归并、长文本证据是否已默认收起。若画面杂乱请先精修再启用。'];
}

function similarHint(result: unknown): string[] {
  const similar = object(result) && Array.isArray(result.similar) ? result.similar.filter(object) : [];
  if (!similar.length) return [];
  return [`已有相近便笺：${similar.slice(0, 3).map(item => `${item.name}${item.purpose ? `（${item.purpose}）` : ''}`).join('、')}。`];
}

/** What still starts a note by itself after a schedule change: the answer the model would otherwise dig out of the code. */
async function triggerHint(app: FeedbackCapabilities, scheduleId: unknown): Promise<string[]> {
  if (typeof scheduleId !== 'string') return [];
  const noteId = (await app.core.getSchedule(scheduleId))?.value.target.noteId;
  const note = noteId ? (await app.core.getNote(noteId))?.value : undefined;
  if (!note) return [];
  const schedules = (await app.core.listSchedules()).filter(row => !isInternalSchedule(row.value) && row.value.target.noteId === note.id && !row.value.paused).map(row => `计划 ${row.value.target.name ?? row.key}`);
  const relations = (await app.skillConnections.list(note.desktopId)).filter(view=>view.enabled&&!view.archived&&view.nodeIds.includes(note.id)).map(view=>`连线 ${view.name}`);
  const parts = [...schedules, ...relations];
  return [`「${note.name}」现在${parts.length ? `还会自动运行：${parts.join('、')}` : '没有会自动运行的计划或连线'}；后台跟进${note.followingPaused ? '已暂停' : '开启（note.pause 可以停）'}。`];
}

async function taskSession(app: FeedbackCapabilities, caller: Caller): Promise<boolean> {
  if (!caller.sessionId) return false;
  const session = (await app.core.getSession(caller.sessionId))?.value;
  return session?.contextMode === 'task' || !!caller.skillCause;
}

function errorHints(method: string): string[] {
  return [METHOD_USAGE[method] ? `${method} 用法：${METHOD_USAGE[method]}` : '用 workbench.help 查看可用方法。'];
}

/** Hints for one finished call. Empty when there is nothing the model needs to know. */
export async function hintsFor(app: FeedbackCapabilities, method: string, input: Record<string, unknown>, caller: Caller, outcome: Outcome): Promise<string[]> {
  if ('error' in outcome) return [...errorHints(method), `可按需读取工具经验：${guidancePath('playbooks/tool-hints.md')}（参考资料，不扩大授权）。`];
  const { result } = outcome;
  if (method === 'run.get' || method === 'run.list') {
    const items = method === 'run.get' ? [result] : object(result) && Array.isArray(result.items) ? result.items : [];
    const ids = items.filter(item => object(item) && item.detailTruncated === true && typeof item.id === 'string').map(item => (item as Record<string, unknown>).id as string);
    if (ids.length) return [`运行输出被截断；用 run.detail {runId, offset?, limit?} 分页读取完整输出（${ids.slice(0, 3).join('、')}），按返回的 nextOffset 续读。`];
  }
  // Actual-note feedback is produced only after screenshot authorization,
  // version/path checks and attachment storage finish in ToolPreviewImages.
  if (method === 'code.activate') return [
    ...(object(result) && result.accepted === true && typeof result.version === 'string'
      ? ['宿主已确认新版本启用；再检查实际页面或业务查询，并在本对话报告结果。']
      : ['激活回执不确定，先用 code.get 核对 activeVersion，不要重复提交。']),
    ...(object(result) && object(result.performance) ? describeProfile(result.performance as unknown as StateProfile) : []),
  ];
  if (method === 'code.save') return [...sampleCheckHint(result),
    ...(object(result) && object(result.performance) ? describeProfile(result.performance as unknown as StateProfile) : [])];
  if (method === 'note.preview') return sampleCheckHint(result);
  if (method === 'schedule.upsert' && input.id && input.status && input.rule === undefined && input.when === undefined) return triggerHint(app, input.id);
  if (method === 'note.describe' && object(result)) return ['按能力目录中目标项的 read 调用 note.interface {noteId,kind,name} 读取精确 schema；不要猜能力名或根据摘要补猜参数。'];
  if (method === 'note.contract.read' && typeof input.path === 'string' && input.path.endsWith('.d.ts')) return ['先用 note.describe {noteId} 找到能力，再按目标项 read 调用 note.interface {noteId,kind,name} 读取精确 schema，不必逐个读类型文件。'];
  if (method === 'run.failures' && Array.isArray(result) && result.length === 0 && input.includeResolved !== true) return ['没有未处理的失败。30 天内已归档或已经恢复的失败用 run.failures {includeResolved: true} 查看。'];
  if (method === 'note.create') {
    const active = object(result) && (result.hasCode === true || typeof result.codeVersion === 'string' && result.codeVersion.length > 0);
    const empty = object(result) && !active && result.lifecycle === 'building' && result.hasCode === false;
    return [
    (empty ? '1. 空容器已创建，building 不表示后台正在实现；当前请求中新建且未交办时，请继续在此 noteId 编写代码。' : active ? '1. 此便笺已有已激活实现；先验证现有能力，不要把它当空容器重复实现。' : '1. 先核对便笺当前实现和能力，再决定需要补充的功能。') + similarHint(result).join(' ') + (object(result) && typeof result.nearIgnored === 'string' ? ' near 指向的便笺不在这张桌面，已按空位自动摆放。' : ''),
    empty ? '2. 无合适模板就参考 templates/starter-note 源码实现；缺用户数据先提供可填写的空状态，不阻塞功能实现。' : '2. 核对现有查询、操作和界面是否满足用户目标；只补缺失部分，保留已有数据和能力。',
    '3. 构图与版式完全自由：compact 一眼传达核心焦点，expanded 承载完整任务；先提炼结论、归并重复项并收起底层证据，写 preview.json 合成记录、config 和 now，不写入实例数据。',
    '4. 交互控件用 @/components/ui/*，颜色引用语义 tokens（支持自由排版、自定义图形与主题内渐变；脱离语义色板或手绘原生控件时设 style: "custom"）。',
    '5. code.save 后对照预览图自审焦点主次、阅读行宽与信息降噪，修复阻断问题与杂乱感后再 code.activate 精确 candidateVersion；未保存源码时不要等构建。',
    '6. 验证真实操作和派生结果后再交付；空容器、静态占位或缺少模板都不是已完成实现。',
    ];
  }
  if ((method === 'note.get' || method === 'code.get') && await taskSession(app, caller)) return ['这是编辑入口；模型便笺用 note.read 查看查询目录、note.query 读取业务数据，无模型便笺用 note.read 读取 state。'];
  return [];
}

/** Shape of a value two levels deep: what a too-large result contains and where to narrow it. */
export function outline(value: unknown, path = '', depth = 0): Record<string, string> {
  const describe = (item: unknown): string => Array.isArray(item) ? `数组（${item.length} 项）` : object(item) ? `对象（${Object.keys(item).length} 个字段）` : typeof item === 'string' ? `文本（${item.length} 字）` : JSON.stringify(item) ?? 'undefined';
  const out: Record<string, string> = { [path || '/']: describe(value) };
  if (depth >= 2 || !object(value)) return out;
  for (const [key, item] of Object.entries(value).slice(0, 40)) Object.assign(out, outline(item, `${path}/${key.replace(/~/g, '~0').replace(/\//g, '~1')}`, depth + 1));
  return out;
}

/** Only the Agent transport gets indexes; RPC/resources keep their complete edit payloads. */
function projectRead(method: string, result: unknown): { result: unknown; hints: string[] } {
  if (!object(result) || (method !== 'note.get' && method !== 'code.get')) return { result, hints: [] };
  const codeIndex = (code: unknown): unknown => !object(code) || !Array.isArray(code.files) ? code : {
    ...code,
    files: code.files.map(file => {
      if (!object(file) || typeof file.content !== 'string') return file;
      const { content, ...metadata } = file;
      return { ...metadata, characters: content.length, bytes: Buffer.byteLength(content) };
    }),
  };
  const code = method === 'code.get' ? result : result.code;
  const hints = object(code) && typeof code.directory === 'string'
    ? ['files 是文件索引（characters 为 UTF-16 长度）；用 code.get({noteId,path,offset?,limit?,sourceVersion?}) 分段读取指定文件的 file.content；传 sourceVersion 可续读同一作者源码版本。', ...(Array.isArray(code.omittedFiles) && code.omittedFiles.length ? ['omittedFiles 的 budget 表示正文超出读取预算，binary 表示二进制，private 表示私密正文未返回，symlink 表示保留的符号链接（不读取目标）；目录读取仍遵守现有权限。'] : [])]
    : [];
  if (method === 'code.get') return { result: codeIndex(result), hints };
  // body/summary are state-derived text, not independent edit metadata.
  const { state, body: _body, summary: _summary, code: _code, ...metadata } = result;
  return {
    result: { ...metadata, ...('state' in result ? { stateOutline: outline(state, '', 1) } : {}), ...(code === undefined ? {} : { code: codeIndex(code) }) },
    hints: ['note.get 只返回编辑元信息；模型便笺用 note.read 查看查询目录、note.query 读取业务数据；无模型便笺用 note.read({noteId,path?}) 读取 state，path 是 JSON Pointer，长文本可加 offset/limit 分段读取。', ...hints],
  };
}

/**
 * Dispatch once, then attach factual feedback. DSH's spill policy owns oversized
 * output retention and readable artifacts; never truncate before it receives
 * the complete result, and never re-dispatch to recover presentation/storage.
 */
export async function dispatchWithFeedback(app: FeedbackCapabilities, method: string, raw: Record<string, unknown>, caller: Caller, signal?: AbortSignal): Promise<unknown> {
  const prepared = prepareInput(method, raw);
  let result: unknown;
  try {
    const input = isRpcMethod(method) ? validateRpcCall(method, prepared.input, caller.kind) : prepared.input;
    result = await app.dispatch(method, input, caller, signal);
  } catch (error) {
    // A cancelled WeChat bootstrap is already a fixed, sanitized provider
    // result. Preserve its lifecycle facts instead of replacing them with the
    // transport's generic AbortError.
    const safeBootstrapCancellation = safeWeChatBootstrapFailure(method, prepared.input, error);
    if (!(safeBootstrapCancellation?.code === 'key_bootstrap_cancelled' && signal?.aborted)) signal?.throwIfAborted();
    const hints = [...prepared.hints, ...await hintsFor(app, method, prepared.input, caller, { error }).catch(() => [])];
    const wechatFailure = safeBootstrapCancellation ?? safeWeChatBootstrapFailure(method, prepared.input, error);
    const httpCode = error instanceof HttpError ? `http-${error.status}` : undefined;
    const code = object(error) && typeof error.code === 'string' && WORKBENCH_ERROR_CODES.has(error.code)
      ? error.code : httpCode && WORKBENCH_ERROR_CODES.has(httpCode) ? httpCode : undefined;
    const proposal = externalProposal(error);
    return {
      ok: false,
      ...(proposal ? {proposal} : {}),
      error: wechatFailure ? '微信首次准备未完成；诊断输出已隐藏。' : message(error),
      ...(code ? { code } : {}),
      ...(wechatFailure ?? {}),
      hints,
    };
  }
  const projected = caller.kind === 'agent' ? projectRead(method, result) : { result, hints: [] };
  const hints = [...prepared.hints, ...projected.hints, ...await hintsFor(app, method, prepared.input, caller, { result }).catch(() => [])];
  return hints.length ? { ok: true, data: projected.result, hints } : projected.result;
}

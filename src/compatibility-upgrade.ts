import type { CoreStore } from './core/store';
import type { ScheduleModel } from './core/types';
import type { Caller, SessionPrepareResult } from './application/contracts';
import type { SessionApplication } from './application/sessions';
import type { HarnessAdapter } from './harness';

export interface IncompatibleNoteItem {
  readonly id: string;
  readonly name: string;
  readonly desktopId?: string;
  readonly problem: string;
}

export interface CompatibilityUpgradeRequest {
  readonly desktopId?: string;
  readonly requestId: string;
  readonly trigger: 'upgrade' | 'import';
  readonly version?: string;
  readonly notes: readonly IncompatibleNoteItem[];
  readonly existingSessionId?: string;
  readonly contextFiles?: readonly string[];
}

export interface CompatibilityUpgradePorts {
  readonly replay?: boolean;
  readonly workspaceRoot: string;
  readonly core: Pick<CoreStore, 'readRecord' | 'writeRecord' | 'getExecutionReceipt' | 'updateSession'>;
  readonly modelCatalog?: HarnessAdapter['modelCatalog'];
  readonly defaultModel?: HarnessAdapter['defaultModel'];
  prepare(input: Record<string, unknown>, caller: Caller): Promise<SessionPrepareResult>;
  runAgent: SessionApplication['run'];
}

export function buildCompatibilityUpgradeGoal(input: {
  readonly trigger: 'upgrade' | 'import';
  readonly version?: string;
  readonly notes: readonly IncompatibleNoteItem[];
}): string {
  const versionLabel = input.version ? ` ${input.version}` : '';
  const header = input.trigger === 'upgrade'
    ? `Worka 刚更新到${versionLabel}。以下便笺在新版本上无法正常运行（已保留便笺源码与数据，未中断桌面）：`
    : `刚导入的以下便笺与当前 Worka${versionLabel} 版本不兼容（已保留便笺源码、数据与连线，未中断导入）：`;
  const items = input.notes.map(row => `- 「${row.name}」(${row.id})：${row.problem.slice(0, 1000)}`).join('\n');
  return `${header}\n${items}
请先主动提醒用户并询问是否升级兼容：
1. 第一步必须立即通过原生提问工具（ask_questions / ask_user_question）向用户说明不兼容的便笺及原因，询问是否现在将它们升级适配到当前 Worka 版本（提供「升级并兼容当前版本 (Recommended)」与「暂不升级，保留现状」两个选项），在用户确认前不要修改任何源码。
2. 若用户选择暂不升级：保持便笺源码、配置与数据原样不动，用一两句话告知后续可随时在对话中要求升级。
3. 若用户确认升级：逐个查明原因并修复——读取源码与诊断（code.get），按新版 SDK 与协议调整代码，用 code.save 保存、code.activate 启用（启用前会用当前数据副本验证，失败返回诊断，原有状态保持安全；必要时可用 code.rollback 回到保留的版本）。保留每个便笺的数据、配置和功能。遇到定制冲突、意图不明确或可能破坏数据的改动，必须通过原生提问工具（ask_questions / ask_user_question）提问并等待回答，不能自行决定，也不能只用普通文字询问。修不好的如实说明原因，最后用一两句话告诉用户结果。`;
}

export async function offerCompatibilityUpgrade(
  ports: CompatibilityUpgradePorts,
  request: CompatibilityUpgradeRequest,
): Promise<{ sessionId?: string; sent: boolean }> {
  if (!request.notes.length || process.env.WORKA_DIAGNOSTICS_ONLY === '1' || ports.replay) {
    return { sent: false };
  }
  let fallbackModel: ScheduleModel | undefined;
  if (typeof ports.modelCatalog === 'function') {
    const catalog = await ports.modelCatalog();
    const availableGroups = catalog.groups.filter(group => group.models.length > 0);
    if (!availableGroups.length) return { sent: false };
    const current = typeof ports.defaultModel === 'function' ? ports.defaultModel() : undefined;
    const currentAvailable = current && availableGroups.some(
      group => group.id === current.provider && group.models.some(m => m.id === current.model),
    );
    if (!currentAvailable) {
      const group = availableGroups.find(g => !g.id.startsWith('relay-'))
        ?? availableGroups.find(g => g.id === 'relay-codex' || g.id === 'relay-claude')
        ?? availableGroups[0]!;
      fallbackModel = { provider: group.id, model: group.models[0]!.id };
    }
  }
  const receiptKey = `compat:prompt:${request.requestId}`;
  const saved = (await ports.core.readRecord<{ sessionId?: string }>('records', receiptKey))?.value;
  if (await ports.core.getExecutionReceipt(request.requestId)) {
    return { ...(saved?.sessionId ? { sessionId: saved.sessionId } : {}), sent: false };
  }
  const desktopId = request.desktopId ?? request.notes.find(row => row.desktopId)?.desktopId;
  let sessionId = request.existingSessionId ?? saved?.sessionId;
  if (!sessionId) {
    sessionId = (await ports.prepare(
      { ...(desktopId ? { desktopId } : {}), cwd: ports.workspaceRoot, ...(fallbackModel ? { modelSelection: fallbackModel } : {}) },
      { kind: 'user' },
    )).sessionId;
    await ports.core.writeRecord('records', receiptKey, { sessionId });
  }
  const title = request.trigger === 'upgrade'
    ? `Worka${request.version ? ` ${request.version}` : ''} 更新后兼容确认`
    : `导入便笺兼容升级确认`;
  await ports.core.updateSession(sessionId, { title });
  await ports.core.writeRecord('records', `updates:repair:${sessionId}`, { noteIds: request.notes.map(row => row.id) });
  const goal = buildCompatibilityUpgradeGoal({
    trigger: request.trigger,
    version: request.version,
    notes: request.notes,
  });
  const wakeReason = request.trigger === 'upgrade' ? 'Worka 更新后检查便笺' : '导入便笺版本不兼容提醒';
  const triggerText = request.trigger === 'upgrade' ? '检查更新后无法运行的便笺' : '提醒升级不兼容的导入便笺';
  await ports.runAgent(
    { goal, contextFiles: [...(request.contextFiles ?? [])], grant: null, wakeReason, ...(fallbackModel ? { model: fallbackModel } : {}) },
    {
      sessionId,
      requestId: request.requestId,
      ...(desktopId ? { desktopId } : {}),
      narration: { trigger: triggerText, outcome: '兼容检查结束' },
    },
    { kind: 'action' },
  );
  return { sessionId, sent: true };
}

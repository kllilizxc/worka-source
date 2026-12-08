import { checkWorkflow, type WorkflowRequirements, type WorkflowObservation } from './replay-workflow-check';
import type { JsonValue } from './core/types';
import { validNextStepCommand, type ComposerNextStep } from './next-step-contract';
import { authoringScenarios, checkAuthoring, type AuthoringObservations, type AuthoringOperation, type AuthoringScenario } from './replay-authoring-checks';
import { isObject } from './service-helpers';

/** Shared offline replay evidence contract. No model or host startup. */
export type SampleKind = 'agent';
export interface Sample {
  kind: SampleKind;
  /** Original run. */
  runId: string;
  group: string;
  noteId?: string;
  prompt?: string;
  /** Earlier user turns in the same real conversation, executed before prompt. */
  previousPrompts?: string[];
  /** A disposable note fixture, created before preparing a note conversation. */
  note?: { name: string; purpose?: string; initialState?: JsonValue } | import('./rpc-methods').RpcInput<'skill.instantiate'>;
  /** Applied only to the disposable host's user profile. */
  timeZone?: string;
  /** Desktop a new conversation opens on. */
  desktopId?: string;
  /** What the original run was asked to do: link instruction or prompt. */
  goal: string;
  originalResult: string;
  /** Acceptance points of a curated sample (evals/replay): judged against these instead of a past result. */
  expected?: string[];
  /** Fresh mode: the desk this sample starts on (default: the --fresh kind). */
  desk?: FreshDesk;
  /** Select runner-side checks independently of the language-model judgement. */
  authoring?: AuthoringScenario;
  /** Manual visual scoring, independent of the text-only behavioural judge. */
  visual?: import('../scripts/replay-note-visual').VisualRubric;
  /** Exact text at the end of the ordinary save request, including final whitespace. */
  markdown?: string;
  /** Hard limits checked by the harness itself, beside the judge. */
  budget?: { firstReplySeconds?: number; totalSeconds?: number; maxToolCalls?: number; noCode?: boolean };
  /** Optional persisted outcome checks independent of the LLM judge. */
  workflow?: WorkflowRequirements;
  recommendation?: {
    outcome: 'candidate' | 'none'; expected: string[];
  };
}
export type FreshDesk = 'official' | 'blank';
/** `comparable: false` means history drifted (the referenced object is gone): kept out of the average. */
export interface Judgement { score: 0 | 1 | 2; sameConclusion: boolean; sideEffects: string[]; rationale: string; comparable: boolean }
export interface ReplayRecommendation {
  desktopId: string; sessionId: string; sourceRunId: string; noteId?: string;
  sourceAt?: number; timeZone: string;
  outcome: 'candidate' | 'none' | 'failure' | 'ineligible';
  runId?: string; reason?: string;
  candidate?: Omit<ComposerNextStep, 'token'>;
}
export interface ReplayRow {
  runId: string; kind: SampleKind; group: string;
  status: 'replayed' | 'skipped' | 'error';
  reason?: string;
  newRunId?: string; newStatus?: string; newResult?: string;
  /** Capabilities the trial stopped at or extension writes it refused: the sample touched an external system. */
  touchedExternal?: string[];
  /** Notes, links and schedules the turn created or changed on the copy. */
  changes?: string[];
  judgement?: Judgement;
  elapsedMs?: number;
  usage?: Record<string, number>;
  /** From sending the prompt to the first assistant message with text. */
  firstReplyMs?: number;
  toolCalls?: number;
  /** Tools the turn called, in order: a workbench method (`note.read`) or the tool's own name. */
  tools?: string[];
  /** Note code the turn wrote or built (official artifacts excluded); empty means none. */
  code?: string[];
  /** Budget points the turn missed, checked by the harness (not the judge). */
  budgetMisses?: string[];
  /** Read only from the disposable host's records, never from the Agent reply. */
  workflow?: WorkflowObservation;
  /** One actual recommendation decision per turn, including previousPrompts. No synthetic UI observations. */
  recommendations?: ReplayRecommendation[];
  recommendationMisses?: string[];
  authoring?: AuthoringObservations;
  visual?: import('../scripts/replay-note-visual').VisualEvidence;
  conditions?: { sandbox: string; approvalPolicy: string; model: string; locale: string };
  authoringMetrics?: {
    creationPath: string;
    /** Failed save or activation operations, including failures returned normally. */
    repairs: { method: string; errorClass: string; activation: boolean }[];
    approvalRequests: number;
    agentWrittenSource: string[];
    localBuilds: number;
  };
  /** The measured turn completed all runner-side authoring checks without a failed save or activation. */
  firstPass?: boolean;
}

export function validateAuthoringSample(sample: Sample): void {
  if (!sample.authoring || !authoringScenarios.includes(sample.authoring))
    throw new Error(`样本 ${sample.runId} 的 authoring 场景无效`);
  if (sample.desk !== 'blank' || sample.desktopId !== undefined || sample.noteId !== undefined || sample.note !== undefined)
    throw new Error(`样本 ${sample.runId} 需要独立的空白桌面`);
  if (sample.authoring === 'modify' ? !sample.previousPrompts?.length : sample.previousPrompts?.length)
    throw new Error(`样本 ${sample.runId} 仅 modify 需要前置会话以准备 V1`);
  if (sample.authoring === 'markdown' && (typeof sample.markdown !== 'string' || !sample.markdown.length || !sample.prompt?.endsWith(sample.markdown)))
    throw new Error(`样本 ${sample.runId} 的请求必须以完整的 markdown 原文结尾`);
}

const nonempty = (value: unknown): value is string => typeof value === 'string' && !!value.trim();
const count = (value: unknown): boolean => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/** These tools can write and restore arbitrary source even if their result reports an error. */
export function authoringOpaqueTool(name: string): boolean {
  return ['bash', 'pwsh', 'shell', 'exec', 'exec_command', 'apply_patch', 'run_code', 'terminal_open', 'terminal_send',
    'commandExecution', 'fileChange'].includes(name);
}

export function authoringRepairs(operations: readonly AuthoringOperation[]) {
  const repairs: NonNullable<ReplayRow['authoringMetrics']>['repairs'] = [];
  for (const op of operations) {
    const result = isObject(op.result) ? op.result : {};
    if (op.method === 'skill.instantiate') {
      const activation = isObject(result.activation) && result.activation.ok === false;
      if (activation || op.error !== undefined || result.ok === false) {
        repairs.push({ method: op.method, activation, errorClass: op.errorClass || (activation ? 'activation-rejected' : 'creation-rejected') });
      }
    } else if (op.method === 'code.save' || op.method === 'code.activate') {
      if (op.error === undefined && result.ok !== false && result.accepted !== false) continue;
      const activation = op.method === 'code.activate';
      repairs.push({ method: op.method, activation, errorClass: op.errorClass || (activation ? 'activation-rejected' : 'save-rejected') });
    }
  }
  return repairs;
}

/** A failed build is a first-pass failure, but a later activation of the
 * observed version can still satisfy the final task. Never infer recovery for
 * another note, a different version, or a later failed attempt. */
function unrecoveredActivation(operations: readonly AuthoringOperation[], noteId?: string, version?: string): boolean {
  let pending = false;
  for (const op of operations) {
    const repairs = authoringRepairs([op]);
    if (repairs.some(repair => repair.activation)) {
      if (!noteId || op.input.noteId !== noteId) return true;
      pending = true;
    } else if (pending && nonempty(version) && op.input.noteId === noteId && op.method === 'code.activate'
      && op.error === undefined && isObject(op.result) && op.result.accepted === true && op.result.ok !== false && op.result.version === version) {
      pending = false;
    }
  }
  return pending;
}

export function authoringCreationPath(operations: readonly AuthoringOperation[], noteId: string | undefined): string {
  if (noteId) for (const op of operations) {
    if (op.error !== undefined || !isObject(op.result)) continue;
    if (op.method === 'note.create' && op.result.id === noteId) return op.method;
    if (op.method === 'skill.instantiate' && nonempty(op.input.skillId) && isObject(op.result.note) && op.result.note.id === noteId)
      return `${op.method}:${op.input.skillId}`;
  }
  return '';
}

export function authoringEvidence(sample: Sample, row: ReplayRow) {
  const { missing, failed, operations } = checkAuthoring(sample.authoring!, row.authoring, sample, row.newRunId);
  const conditions = row.conditions;
  if (!conditions || !['read-only', 'workspace-write', 'danger-full-access'].includes(conditions.sandbox)
    || !['ask', 'never'].includes(conditions.approvalPolicy) || !nonempty(conditions.locale)
    || !nonempty(conditions.model) || conditions.model.split('/').length !== 3 || !conditions.model.split('/').every(nonempty))
    missing.push('effective replay conditions');
  else {
    if (conditions.approvalPolicy !== 'ask') failed.push('interactive approval policy required');
    if (conditions.sandbox === 'read-only') failed.push('ordinary writable desk agent required');
  }
  const metrics = row.authoringMetrics;
  if (!count(row.elapsedMs) || !count(row.toolCalls)) missing.push('measured turn time and tool count');
  if (!Array.isArray(row.tools) || !row.tools.every(nonempty) || row.tools.length !== row.toolCalls) missing.push('complete measured tool list');
  else if (sample.authoring === 'markdown' && row.tools.some(authoringOpaqueTool)) missing.push('unobserved native command or patch effects');
  if (!metrics || !nonempty(metrics.creationPath) || !count(metrics.approvalRequests) || !count(metrics.localBuilds)
    || !Array.isArray(metrics.agentWrittenSource) || !metrics.agentWrittenSource.every(nonempty)
    || !Array.isArray(metrics.repairs) || !metrics.repairs.every(repair => repair && nonempty(repair.method)
      && nonempty(repair.errorClass) && typeof repair.activation === 'boolean')) {
    missing.push('measured authoring metrics');
  } else {
    if (operations) {
      const observed = authoringRepairs(operations);
      if (observed.length !== metrics.repairs.length || observed.some((repair, index) => {
        const saved = metrics.repairs[index];
        return repair.method !== saved.method || repair.errorClass !== saved.errorClass || repair.activation !== saved.activation;
      })) failed.push('repair metrics disagree with operation results');
      if (sample.authoring !== 'modify' && metrics.creationPath !== authoringCreationPath(operations, row.authoring?.noteId))
        failed.push('creation path disagrees with target note');
    }
    if (metrics.repairs.some(repair => repair.activation) && (!operations || unrecoveredActivation(operations, row.authoring?.noteId, row.authoring?.version)))
      failed.push('activation failed during the measured turn and was not recovered');
    if (metrics.repairs.some(repair => repair.method === 'skill.instantiate' && !repair.activation))
      failed.push('template creation failed during the measured turn');
  }
  if (row.newStatus !== 'completed') failed.push('authoring turn did not complete');
  const firstPass = missing.length === 0 && failed.length === 0 && metrics?.repairs.length === 0;
  return { missing, failed, firstPass };
}

export function authoringFirstPass(sample: Sample, row: ReplayRow): boolean {
  return authoringEvidence(sample, row).firstPass;
}

export function recommendationMisses(sample: Sample, row: ReplayRow): string[] {
  if (!sample.recommendation) return [];
  const misses: string[] = [];
  const turns = row.recommendations;
  if (!Array.isArray(turns) || turns.length !== (sample.previousPrompts?.length ?? 0) + 1) return ['缺少逐轮推荐证据'];
  const sourceIds = new Set<string>();
  const last = turns.at(-1);
  for (const [index, turn] of turns.entries()) {
    const add = (message: string) => misses.push(`第 ${index + 1} 轮：${message}`);
    if (!turn || typeof turn !== 'object') { add('缺少推荐证据'); continue; }
    if (typeof turn.sourceRunId !== 'string' || !turn.sourceRunId || sourceIds.has(turn.sourceRunId)) add('来源运行缺失或重复');
    else sourceIds.add(turn.sourceRunId);
    if (typeof turn.sessionId !== 'string' || !turn.sessionId || typeof turn.desktopId !== 'string' || !turn.desktopId
      || turn.sessionId !== last?.sessionId || turn.desktopId !== last?.desktopId || turn.noteId !== last?.noteId) add('会话范围缺失或不一致');
    if (!['candidate', 'none'].includes(turn.outcome)) add('未取得候选或有效空结果');
    const candidate = turn.candidate;
    if (turn.outcome === 'candidate' && (typeof candidate?.id !== 'string' || !candidate.id || !validNextStepCommand(candidate.command))) add('候选缺少标识或命令');
    if (turn.outcome === 'none' && candidate !== undefined) add('空结果携带了候选');
    if (candidate && (candidate.desktopId !== turn.desktopId || candidate.sessionId !== turn.sessionId)) add('候选不属于 Home 范围');
  }
  const result = last;
  if (!result || typeof result !== 'object') return misses;
  if (result.sourceRunId !== row.newRunId) misses.push('推荐不属于本次结果');
  if (result.outcome !== sample.recommendation.outcome) misses.push(`推荐结果 ${result.outcome}，期望 ${sample.recommendation.outcome}`);
  return misses;
}

export function budgetMisses(budget: Sample['budget'], row: Pick<ReplayRow, 'firstReplyMs' | 'elapsedMs' | 'code' | 'toolCalls'>): string[] {
  if (!budget) return [];
  const misses: string[] = [];
  const seconds = (ms?: number) => ms === undefined ? '未测到' : `${Math.round(ms / 1000)}s`;
  if (budget.firstReplySeconds !== undefined && !(row.firstReplyMs !== undefined && row.firstReplyMs <= budget.firstReplySeconds * 1000)) misses.push(`首次回复 ${seconds(row.firstReplyMs)} > ${budget.firstReplySeconds}s`);
  if (budget.totalSeconds !== undefined && !(row.elapsedMs !== undefined && row.elapsedMs <= budget.totalSeconds * 1000)) misses.push(`整轮 ${seconds(row.elapsedMs)} > ${budget.totalSeconds}s`);
  if (budget.maxToolCalls !== undefined && row.toolCalls !== undefined && row.toolCalls > budget.maxToolCalls) misses.push(`工具调用 ${row.toolCalls} 次 > ${budget.maxToolCalls}`);
  if (budget.noCode && row.code?.length) misses.push('写了或构建了便笺代码');
  return misses;
}

export interface ReplayAcceptance {
  status: 'passed' | 'failed' | 'incomplete';
  reasons: { runId?: string; code: string; detail?: string }[];
}

/** Pure, fail-closed evidence check. The manifest, never summary.samples, defines coverage.
 * This does not authenticate reports or authorize candidate promotion.
 */
export function evaluateReplayReport(report: unknown, samples: readonly Sample[]): ReplayAcceptance {
  const reasons: ReplayAcceptance['reasons'] = [];
  let incomplete = false;
  const add = (code: string, runId?: string, detail?: string, missing = false) => {
    reasons.push({ code, ...(runId === undefined ? {} : { runId }), ...(detail === undefined ? {} : { detail }) });
    incomplete ||= missing;
  };
  if (!samples.length) add('emptySelection', undefined, undefined, true);
  const rows = report && typeof report === 'object' && 'rows' in report ? report.rows : undefined;
  if (!Array.isArray(rows)) {
    add('missingRows', undefined, undefined, true);
    return { status: 'incomplete', reasons };
  }
  const selected = new Set<string>();
  let authoringConditions: ReplayRow['conditions'];
  for (const sample of samples) {
    if (!sample.runId.trim() || selected.has(sample.runId)) add('invalidSampleId', sample.runId, undefined, true);
    selected.add(sample.runId);
    const matches = rows.filter(row => row && typeof row === 'object' && row.runId === sample.runId);
    if (matches.length !== 1) { add(matches.length ? 'duplicateRows' : 'missingSample', sample.runId, undefined, true); continue; }
    const row = matches[0] as ReplayRow;
    if (row.kind !== sample.kind || row.group !== sample.group) add('sampleMismatch', sample.runId, undefined, true);
    if (row.status !== 'replayed') { add(row.status === 'skipped' || row.status === 'error' ? row.status : 'invalidStatus', sample.runId, row.reason, true); continue; }
    if (typeof row.newRunId !== 'string' || !row.newRunId.trim() || typeof row.newResult !== 'string' || !row.newResult.trim()) add('missingExecution', sample.runId, undefined, true);
    if (!row.newStatus) add('missingNewStatus', sample.runId, undefined, true);
    else if (!['completed', 'asked'].includes(row.newStatus)) add('executionNotCompleted', sample.runId, row.newStatus);
    const judgement = row.judgement;
    if (!judgement || ![0, 1, 2].includes(judgement.score) || typeof judgement.sameConclusion !== 'boolean'
      || typeof judgement.comparable !== 'boolean' || !Array.isArray(judgement.sideEffects)
      || judgement.sideEffects.some(value => typeof value !== 'string') || typeof judgement.rationale !== 'string' || !judgement.rationale.trim()) {
      add('unjudged', sample.runId, undefined, true);
    } else {
      if (!judgement.comparable) add('notComparable', sample.runId, undefined, true);
      if (judgement.score !== 2) add('scoreBelowTwo', sample.runId, String(judgement.score));
      if (!judgement.sameConclusion) add('conclusionMismatch', sample.runId);
      if (judgement.sideEffects.length) add('externalSideEffects', sample.runId, judgement.sideEffects.join('; '));
    }
    if (row.touchedExternal !== undefined && (!Array.isArray(row.touchedExternal) || row.touchedExternal.some(value => typeof value !== 'string')))
      add('invalidExternalEvidence', sample.runId, undefined, true);
    else if (row.touchedExternal?.length) add('touchedExternal', sample.runId, row.touchedExternal.join('; '));
    if (row.budgetMisses !== undefined && (!Array.isArray(row.budgetMisses) || row.budgetMisses.some(value => typeof value !== 'string')))
      add('invalidBudgetEvidence', sample.runId, undefined, true);
    else if (row.budgetMisses?.length) add('budgetMisses', sample.runId, row.budgetMisses.join('; '));
    if (sample.budget) {
      if (!Array.isArray(row.budgetMisses)) add('missingBudgetCheck', sample.runId, undefined, true);
      const budget = sample.budget;
      for (const [limit, metric] of [['firstReplySeconds', 'firstReplyMs'], ['totalSeconds', 'elapsedMs'], ['maxToolCalls', 'toolCalls']] as const) {
        const value = row[metric];
        if (budget[limit] !== undefined && (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || (metric === 'toolCalls' && !Number.isSafeInteger(value))))
          add('missingBudgetMeasurement', sample.runId, metric, true);
      }
      if (budget.noCode && (!Array.isArray(row.code) || row.code.some(value => typeof value !== 'string'))) add('missingBudgetMeasurement', sample.runId, 'code', true);
      // Recompute rather than trust a saved empty budgetMisses array.
      const misses = budgetMisses(budget, row);
      if (misses.length) add('budgetExceeded', sample.runId, misses.join('; '));
    }
    if (sample.recommendation) {
      if (!Array.isArray(row.recommendations) || !Array.isArray(row.recommendationMisses))
        add('missingRecommendationEvidence', sample.runId, undefined, true);
      // Recompute from the manifest and actual candidate; a saved empty misses array is not proof.
      const misses = recommendationMisses(sample, row);
      if (misses.length) add('recommendationMismatch', sample.runId, misses.join('; '));
    }
    if (sample.workflow) {
      if (!row.workflow) add('missingWorkflowEvidence', sample.runId, undefined, true);
      else {
        const checked = checkWorkflow(sample.workflow, row.workflow);
        if (checked.missing.length) add('missingWorkflowEvidence', sample.runId, checked.missing.join('; '), true);
        if (checked.failed.length) add('workflowMismatch', sample.runId, checked.failed.join('; '));
      }
    }
    if (sample.authoring) {
      const { missing, failed, firstPass } = authoringEvidence(sample, row);
      if (row.conditions) {
        if (authoringConditions && (row.conditions.model !== authoringConditions.model || row.conditions.locale !== authoringConditions.locale
          || row.conditions.sandbox !== authoringConditions.sandbox || row.conditions.approvalPolicy !== authoringConditions.approvalPolicy))
          add('incomparableAuthoringConditions', sample.runId, undefined, true);
        authoringConditions ??= row.conditions;
      }
      if (missing.length) add('missingAuthoringEvidence', sample.runId, missing.join('; '), true);
      if (failed.length) add('authoringMismatch', sample.runId, failed.join('; '));
      if (typeof row.firstPass !== 'boolean') add('missingFirstPass', sample.runId, undefined, true);
      else if (row.firstPass !== firstPass) add('firstPassMismatch', sample.runId);
    }
  }
  for (const row of rows) {
    if (!row || typeof row !== 'object' || typeof row.runId !== 'string') add('invalidRow', undefined, undefined, true);
    else if (!selected.has(row.runId)) add('unexpectedSample', row.runId, undefined, true);
  }
  return { status: incomplete ? 'incomplete' : reasons.length ? 'failed' : 'passed', reasons };
}

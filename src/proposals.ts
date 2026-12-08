import { authorizeEffect, externalRpcProposal, refuseEffectInTrial } from './external-actions';
import type { Caller } from './application/contracts';
import { createHash } from 'node:crypto';
import type { CoreStore } from './core/store';
import { canonicalJson } from './canonical-json';
import { ProposalPort } from './domain-ports/proposals';

export interface ProposalOperation { kind?: 'git-merge' | 'pr-merge'; repository: string; targetRef: string; expectedBase: string; head: string; worktree?: string; url?: string }
export type ProposalStatus = 'draft' | 'pending-approval' | 'approved' | 'rejected' | 'applied' | 'unknown'
export interface ProposalDefinition { id: string; summary: string; evidence: string[]; operations: ProposalOperation[] }
export interface Proposal extends ProposalDefinition { status?: ProposalStatus }
export interface ProposalReceiptOperation { operation: ProposalOperation; status: 'pending' | 'applying' | 'applied' | 'failed' | 'unknown'; result?: string; error?: string }
export interface ProposalReceipt {
  id: string
  hash: string
  /** Frozen review material used to compute `hash`; it is never authorization. */
  proposal?: ProposalDefinition
  status: 'pending-approval' | 'rejected' | 'approved' | 'applying' | 'applied' | 'partial' | 'unknown'
  approvedAt?: number
  sessionId?: string
  operations: ProposalReceiptOperation[]
}
export interface ProposalTarget { noteId: string; delegationId: string; proposalId: string; expectedHash?: string }
type Command = (cwd: string, argv: string[]) => Promise<string>;

/** A read-only receipt projection. The matcher is host-owned, never authorization. */
export interface ProposalProjection {
  readonly status: ProposalReceipt['status'];
  matches(value: unknown): boolean;
}

function definitionFrom(value: unknown): ProposalDefinition | undefined {
  if (!object(value)) return undefined;
  if (typeof value.id !== 'string' || typeof value.summary !== 'string') return undefined;
  if (!Array.isArray(value.evidence) || !value.evidence.every(item => typeof item === 'string')) return undefined;
  if (!Array.isArray(value.operations) || !value.operations.every(isProposalOperation)) return undefined;
  if (!value.summary.trim() || !value.evidence.length || !value.operations.length) return undefined;
  return {
    id: value.id,
    summary: value.summary,
    evidence: [...value.evidence],
    operations: value.operations.map(operation => ({ ...operation })),
  };
}

function isProposalOperation(value: unknown): value is ProposalOperation {
  if (!object(value)) return false;
  return typeof value.repository === 'string'
    && typeof value.targetRef === 'string'
    && typeof value.expectedBase === 'string'
    && typeof value.head === 'string';
}

function definitionHash(definition: ProposalDefinition): string {
  return createHash('sha256').update(canonicalJson(definition)).digest('hex');
}

function proposalKey(target: ProposalTarget, hash: string): string {
  return `proposal:${target.noteId}:${target.delegationId}:${target.proposalId}:${hash}`;
}

function validateHash(value: string): string {
  if (!/^[a-f\d]{64}$/i.test(value)) throw new Error('hash 需要 64 位十六进制文本');
  return value.toLowerCase();
}

function object(value: unknown): value is Record<string, any> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Only this host-owned receipt can authorize the exact proposal. Author state is review material. */
export class ProposalService {
  private tasks = new Map<string, Promise<ProposalReceipt>>();
  constructor(private core: CoreStore, private command: Command, private proposals: Pick<ProposalPort, 'read' | 'project'> = new ProposalPort()) {}
  private async load(target: ProposalTarget) {
    const value = await this.proposals.read(target);
    const definition = definitionFrom(value);
    if (!object(value) || value.id !== target.proposalId) throw new Error('找不到当前合入提案');
    if (!definition) throw new Error('提案需要说明、验证证据和具体操作');
    const hash = definitionHash(definition);
    return { proposal: definition, hash, key: proposalKey(target, hash) };
  }
  /**
   * Read a host receipt without changing which proposal `apply` is allowed to
   * execute. With a hash, this is an exact historical lookup even when the
   * current author state has since changed.
   */
  async get(target: ProposalTarget, hash?: string): Promise<ProposalReceipt | null> {
    const requestedHash = hash === undefined ? undefined : validateHash(hash);
    const loaded = requestedHash === undefined ? await this.load(target) : undefined;
    const receiptHash = requestedHash ?? loaded!.hash;
    const key = loaded?.key ?? proposalKey(target, receiptHash);
    const receipt = (await this.core.readRecord<ProposalReceipt>('records', key))?.value;
    if (!receipt || receipt.id !== key || receipt.hash !== receiptHash) return null;
    // This is a view projection only. The receipt above remains the sole
    // authority for an already approved/applied host operation.
    await this.reconcileView(target, receipt);
    return receipt;
  }
  async apply(target: ProposalTarget, caller: Caller & { signal?: AbortSignal }): Promise<ProposalReceipt> {
    refuseEffectInTrial(caller, 'proposal.apply');
    const loaded = await this.load(target);
    if (target.expectedHash !== undefined && validateHash(target.expectedHash) !== loaded.hash) throw new Error('提案内容已变化，需要重新核对和审批');
    const key = `${target.noteId}:${target.delegationId}`;
    if (this.tasks.has(key)) throw new Error('该委托已有合入操作正在处理');
    const task = this.perform(target, loaded, caller).finally(() => this.tasks.delete(key));
    this.tasks.set(key, task); return task;
  }
  private async perform(target: ProposalTarget, loaded: Awaited<ReturnType<ProposalService['load']>>, caller: Caller & { signal?: AbortSignal }): Promise<ProposalReceipt> {
    // A resumed receipt is edited as operations settle; stored values are frozen.
    const stored = (await this.core.readRecord<ProposalReceipt>('records', loaded.key))?.value;
    const receipt: ProposalReceipt = stored ? structuredClone(stored) : {
      id: loaded.key, hash: loaded.hash, status: 'pending-approval' as const, ...(caller.sessionId ? {sessionId:caller.sessionId} : {}),
      proposal: loaded.proposal,
      operations: loaded.proposal.operations.map(operation => ({ operation, status: 'pending' as const })),
    };
    const save = async () => {
      await this.core.writeRecord('records', loaded.key, receipt);
      await this.reconcileView(target, receipt);
    };
    const unchanged = async () => { if ((await this.load(target)).hash !== loaded.hash) throw new Error('提案内容已变化，需要重新核对和审批'); };
    if (receipt.status === 'applied') {
      await this.reconcileView(target, receipt);
      return receipt;
    }
    for (const op of receipt.operations) {
      caller.signal?.throwIfAborted();
      const check = await this.inspect(op.operation);
      if (check.applied) { op.status = 'applied'; op.result = check.detail; continue; }
      if (op.status === 'applying' || op.status === 'unknown') {
        op.status = 'unknown'; op.error = '上次合入结果未确认，请核实后创建新的提案'; receipt.status = 'unknown'; await save(); return receipt;
      }
      if (op.status === 'applied') throw new Error('之前已合入的提交当前不在目标分支，需要重新判断');
    }
    if (receipt.operations.every(o => o.status === 'applied')) { receipt.status = 'applied'; await save(); return receipt; }
    if (!receipt.approvedAt) {
      const review = externalRpcProposal(target.noteId,'proposal.apply',{...target,expectedHash:loaded.hash},`合入 ${loaded.proposal.summary}`);
      if (review) review.request += `\n提案详情：${JSON.stringify(loaded.proposal)}`;
      await authorizeEffect(this.core, target.noteId, caller, {proposal:review,reason:`合入这些已验证成果：\n${loaded.proposal.summary}\n${loaded.proposal.evidence.join('\n')}\n${loaded.proposal.operations.map(o => `${o.repository} → ${o.targetRef}\n${o.expectedBase} → ${o.head}${o.url ? `\n${o.url}` : ''}`).join('\n\n')}\n提案版本：${loaded.hash}`});
      await unchanged();
      receipt.status = 'approved'; receipt.approvedAt = Date.now(); await save();
    }
    for (const op of receipt.operations) {
      if (op.status === 'applied') continue;
      try {
        caller.signal?.throwIfAborted();
        await unchanged();
        const check = await this.inspect(op.operation);
        if (!check.applied) {
          op.status = 'applying'; receipt.status = 'applying'; await save();
          await unchanged();
          await this.merge(op.operation);
        }
        const actual = await this.inspect(op.operation);
        if (!actual.applied) throw new Error('合入命令返回后未核实到目标提交');
        op.status = 'applied'; op.result = actual.detail; delete op.error; await save();
      } catch (error) {
        op.status = op.status === 'applying' ? 'unknown' : 'failed'; op.error = String(error);
        receipt.status = receipt.operations.some(o => o.status === 'applied') ? 'partial' : 'unknown'; await save();
        return receipt;
      }
    }
    receipt.status = 'applied'; await save(); return receipt;
  }
  /** Project a receipt into matching author state without granting authority. */
  private async reconcileView(target: ProposalTarget, receipt: ProposalReceipt): Promise<void> {
    await this.proposals.project(target, {
      status: receipt.status,
      matches: value => {
        const definition = definitionFrom(value);
        return !!definition && definition.id === target.proposalId && definitionHash(definition) === receipt.hash;
      },
    });
  }
  private async git(op: ProposalOperation, ...args: string[]) { return this.command(op.repository, ['git', ...args]); }
  private async inspect(op: ProposalOperation): Promise<{ applied: boolean; detail: string }> {
    if (!op.repository || !op.targetRef || !/^[a-f0-9]{40,64}$/i.test(op.head) || !/^[a-f0-9]{40,64}$/i.test(op.expectedBase)) throw new Error('合入需要实际仓库、目标分支和完整提交号');
    const target = op.targetRef.replace(/^refs\/heads\//, '');
    await this.git(op, 'check-ref-format', `refs/heads/${target}`);
    if (op.kind === 'pr-merge') {
      if (!op.url || !/^https:\/\/[^/]+\/[^/]+\/[^/]+\/pull\/\d+$/.test(op.url)) throw new Error('需要具体 PR 链接');
      const pr = JSON.parse(await this.command(op.repository, ['gh', 'pr', 'view', op.url, '--json', 'state,headRefOid,baseRefName,baseRefOid,mergeCommit']));
      if (pr.headRefOid !== op.head || pr.baseRefName !== target) throw new Error('PR 代码或目标分支已变化');
      if (pr.state === 'MERGED') return { applied: true, detail: `${op.url} 已合并 ${pr.mergeCommit?.oid ?? ''}` };
      if (pr.state !== 'OPEN' || pr.baseRefOid !== op.expectedBase) throw new Error('PR 不可合入或目标分支已变化');
      return { applied: false, detail: op.url };
    }
    if (op.kind && op.kind !== 'git-merge') throw new Error('不支持的合入操作');
    const actual = await this.git(op, 'rev-parse', '--verify', `refs/heads/${target}`);
    if (actual === op.head) return { applied: true, detail: `${target} = ${actual}` };
    try { await this.git(op, 'merge-base', '--is-ancestor', op.head, actual); return { applied: true, detail: `${target} 包含 ${op.head}` }; } catch {}
    if (actual !== op.expectedBase) throw new Error('目标分支已变化，需要更新提案');
    await this.git(op, 'merge-base', '--is-ancestor', op.expectedBase, op.head);
    if (op.worktree && await this.command(op.worktree, ['git', 'rev-parse', 'HEAD']) !== op.head) throw new Error('候选工作区版本已变化');
    return { applied: false, detail: target };
  }
  private async merge(op: ProposalOperation) {
    if (op.kind === 'pr-merge') {
      await this.command(op.repository, ['gh', 'pr', 'merge', op.url!, '--merge', '--match-head-commit', op.head]); return;
    }
    const ref = `refs/heads/${op.targetRef.replace(/^refs\/heads\//, '')}`;
    const worktrees = await this.git(op, 'worktree', 'list', '--porcelain');
    const checkedOut = worktrees.split('\n\n').find(block => block.split('\n').includes(`branch ${ref}`))?.split('\n').find(line => line.startsWith('worktree '))?.slice(9);
    if (checkedOut) {
      if (await this.command(checkedOut, ['git', 'status', '--porcelain'])) throw new Error('目标工作区有未提交修改');
      if (await this.command(checkedOut, ['git', 'rev-parse', 'HEAD']) !== op.expectedBase) throw new Error('目标工作区已变化');
      await this.command(checkedOut, ['git', 'merge', '--ff-only', '--no-edit', op.head]);
    } else await this.git(op, 'update-ref', ref, op.head, op.expectedBase);
  }
}

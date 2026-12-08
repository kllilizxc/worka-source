import type { JsonValue } from './core/types';
import { AdmissionOwner } from './lifecycle/admission-owner';

/** Host-owned protocol for an extension's reviewable, related action targets. */
export interface ActionReviewTarget { kind: string; kindLabel?: string; noteId: string; id: string }
export interface ActionReviewRequest { noteId: string; action: string; input: Record<string, unknown> }
export interface ActionReviewPlan { fingerprint: string; sources: Array<ActionReviewTarget & { label: string }>; related: Array<ActionReviewTarget & { label: string }>; warnings: string[] }
export interface ActionReviewer {
  /** The review covers optional related effects; preserve the requested source action if review fails. */
  sourceActionOnReviewFailure?: boolean;
  plan(request: ActionReviewRequest): Promise<ActionReviewPlan | null>;
  execute(request: ActionReviewRequest, fingerprint: string, includeRelated: boolean, run: () => Promise<JsonValue>): Promise<JsonValue>;
}

/** An optional capability. With no adapter, ordinary note actions stay usable. */
interface ReviewerEntry { reviewer: ActionReviewer; owner: AdmissionOwner }
export class ActionReviewRegistry {
  private reviewers = new Map<string, ReviewerEntry>();
  register(name: string, reviewer: ActionReviewer): () => Promise<void> {
    if (this.reviewers.has(name)) throw Error(`Action reviewer already registered: ${name}`);
    const entry: ReviewerEntry = {reviewer, owner: new AdmissionOwner('Action reviewer')};
    this.reviewers.set(name, entry);
    return () => {
      if (this.reviewers.get(name) === entry) this.reviewers.delete(name);
      return entry.owner.close();
    };
  }
  private plans(request: ActionReviewRequest) {
    return Promise.all([...this.reviewers.values()].map(async entry => ({entry,
      plan: await entry.owner.run(() => entry.reviewer.plan(request))})));
  }
  async plan(request: ActionReviewRequest): Promise<ActionReviewPlan | null> {
    const applicable = (await this.plans(request)).filter(entry => entry.plan !== null);
    if (applicable.length > 1) {
      if (applicable.every(entry => entry.entry.reviewer.sourceActionOnReviewFailure)) return null;
      throw Error('Multiple extensions require review of this action');
    }
    return applicable[0]?.plan ?? null;
  }
  async execute(request: ActionReviewRequest, fingerprint: string, includeRelated: boolean, run: () => Promise<JsonValue>): Promise<JsonValue> {
    let plans: Array<{entry:ReviewerEntry;plan:ActionReviewPlan|null}>;
    try { plans = await this.plans(request); }
    catch {
      const [entry] = this.reviewers.values();
      if (this.reviewers.size === 1 && entry?.reviewer.sourceActionOnReviewFailure) return run();
      throw Error('Action review extension is unavailable');
    }
    const applicable = plans.filter(entry => entry.plan !== null);
    // Reviews only authorize optional cross-note effects. If their scope went
    // stale or the reviewer disappeared, keep the requested source action usable.
    if (!applicable.length || applicable.length > 1) {
      if (this.reviewers.size === 1 && [...this.reviewers.values()][0]!.reviewer.sourceActionOnReviewFailure) return run();
      throw Error('Action review changed or its extension is unavailable');
    }
    const {entry} = applicable[0]!;
    if (applicable[0]!.plan!.fingerprint !== fingerprint) {
      if (!entry.reviewer.sourceActionOnReviewFailure) throw Error('Action review changed or its extension is unavailable');
      return entry.owner.run(() => entry.reviewer.execute(request, fingerprint, false, run));
    }
    // Keep the planned provider identity. A replacement cannot inherit this approval.
    return entry.owner.run(() => entry.reviewer.execute(request, fingerprint, includeRelated, run));
  }
}

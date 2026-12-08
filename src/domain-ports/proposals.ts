import type { ProposalProjection, ProposalTarget } from '../proposals';
import { SingleProvider, Subscribers } from '../lifecycle/registrations';

export type ProposalReader = (target: ProposalTarget) => Promise<unknown>;
export type ProposalProjector = (target: ProposalTarget, projection: ProposalProjection) => Promise<void>;
export interface ProposalProvider { read: ProposalReader; project: ProposalProjector }
/** One source of review material, many receipt views. Approval authority stays in ProposalService. */
export class ProposalPort {
  private readonly reader = new SingleProvider<ProposalReader>('proposal.read');
  private readonly projections = new Subscribers<ProposalProjector>('proposal projections');
  get available() { return this.reader.available; }
  get hasProjections() { return this.projections.available; }
  registerReader(reader: ProposalReader) { return this.reader.register(reader); }
  subscribeProjection(project: ProposalProjector) { return this.projections.register(project); }
  read(target: ProposalTarget) { return this.reader.call(read => read(target)); }
  project(target: ProposalTarget, projection: ProposalProjection) {
    // Each projection gets a read-only receipt vocabulary; no execution or approval callback.
    const view = Object.freeze({...projection});
    return this.projections.notify(project => project(Object.freeze({...target}), view));
  }
}

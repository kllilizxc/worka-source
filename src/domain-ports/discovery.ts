import { SingleProvider } from '../lifecycle/registrations';
import type { Caller } from '../application/contracts';

export interface DiscoveryCandidate {
  kind: 'document'; noteId: string; title: string; resourcePath: string; path: string;
  read: { method: 'call'; input: { noteId: string; kind: 'query'; name: 'document'; input: { resourcePath: string; path: string } } };
}
export type DiscoveryNotes = ReadonlyArray<{ id: string; authoredName?: string; queries: readonly string[] }>;
export type DiscoveryProvider = (query: string, caller: Caller, notes: DiscoveryNotes) => Promise<{ candidates: DiscoveryCandidate[]; incomplete: boolean }>;
/** Providers search their own registered resources using caller authorization. */
export class DiscoveryPort {
  private readonly provider = new SingleProvider<DiscoveryProvider>('discovery');
  register(provider: DiscoveryProvider) { return this.provider.register(provider); }
  async search(query: string, caller: Caller, notes: DiscoveryNotes) { return await this.provider.optional(search => search(query, caller, notes)) ?? { candidates: [], incomplete: false }; }
}

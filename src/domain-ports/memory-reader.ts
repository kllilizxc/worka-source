import { SingleProvider } from '../lifecycle/registrations';

export interface MemoryReaderEntry {
  readonly id: string;
  readonly kind: 'user';
  readonly label: string;
  readonly root: string;
}
export type MemoryReader = (memoryRoot: string, entries: readonly MemoryReaderEntry[]) => Promise<boolean>;
/** The registered provider maintains resources on an existing memory reader. */
export class MemoryReaderPort {
  private readonly provider = new SingleProvider<MemoryReader>('memory.reader');
  get available() { return this.provider.available; }
  register(provider: MemoryReader) { return this.provider.register(provider); }
  ensure(memoryRoot: string, entries: readonly MemoryReaderEntry[] = []) { return this.provider.optional(ensure => ensure(memoryRoot, entries)); }
}

export interface TreeSize {
  /** Sum of regular-file lengths; not filesystem allocation or compressed bytes. */
  fileBytes: number;
  files: number;
  links: number;
  groups: Record<string, number>;
  groupFiles?: Record<string, number>;
  largest: { path: string; bytes: number }[];
  subtreeFileBytes?: number;
}
export interface RuntimeLink { path: string; link: string; target: string }
export interface RemovedArchive { path: string; bytes: number; installed: string; version: string }
export interface SharedDependency { path: string; shared: string; bytes: number }
export interface PrunedPayload { removedBytes: number; removedFiles: number; removedPackages: string[] }
export interface RuntimePayloadReport {
  format: 1;
  archives: RemovedArchive[];
  dependencies: SharedDependency[];
  pruned?: PrunedPayload;
  optionalTunnel?: { id: string; name: string; version: string; asset: string; executable: string; sha256: string; bytes: number };
  runtimeEntryBundle?: { host: string; workers: string[] };
  spectrumBundle?: { package: '@adobe/react-spectrum'; version: string; exports: number; esmFiles: number; legacyFiles: number; before: { files: number; bytes: number }; after: { files: number; bytes: number } };
  dateFnsBundle?: { package: 'date-fns'; version: string; exports: number; esmFiles: number; before: { files: number; bytes: number }; after: { files: number; bytes: number } };
  /** A second dereferenced Worka copy that was avoided, before dependency deduplication. */
  avoidedWorkaFileBytes: number;
  canonicalWorka?: { path: string; rewrittenLinks: number };
  removedFileBytes: number;
  runtime: TreeSize;
}
export function inside(root: string, path: string): boolean;
export function maybeStat(path: string): Promise<import('node:fs').Stats | undefined>;
export function auditRuntimeLinks(runtime: string, options?: { allowAbsoluteLinks?: boolean }): Promise<{ links: RuntimeLink[] }>;
export function measureTree(root: string, options?: { subtreePrefix?: string }): Promise<TreeSize>;
export function installedArchiveInputs(runtime: string, precollectedLinks?: RuntimeLink[]): Promise<RemovedArchive[]>;
export function pruneRuntimePayload(runtime: string, options?: { platform?: string; arch?: string }): Promise<PrunedPayload>;
export function bundleRuntimeEntries(runtime: string): Promise<NonNullable<RuntimePayloadReport['runtimeEntryBundle']> | undefined>;
export function bundleNoteSpectrum(runtime: string): Promise<NonNullable<RuntimePayloadReport['spectrumBundle']> | undefined>;
export function bundleNoteDateFns(runtime: string): Promise<NonNullable<RuntimePayloadReport['dateFnsBundle']> | undefined>;
export function deduplicateRuntimeDependencies(runtime: string): Promise<SharedDependency[]>;
export function copyRuntimePayload(source: string, destination: string, options?: { dereference?: boolean }): Promise<RuntimePayloadReport>;

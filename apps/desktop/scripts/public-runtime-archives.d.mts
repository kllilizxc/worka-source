export interface RuntimeArchiveLock {
  packages?: Record<string, {
    version?: string;
    resolved?: string;
    integrity?: string;
    dependencies?: Record<string, string>;
    link?: boolean;
  }>;
}
export interface ArchivePlanOptions {
  /** Already validated edition-specific replacements; never used as fetch URLs. */
  replacements?: Record<string, string>;
  /** The current runtime manifest, to reject stale fallback versions. */
  dependencies?: Record<string, string>;
}
export interface PublicRuntimeArchive {
  name: string;
  version: string;
  repository: string;
  sha256: string;
  integrity: string;
  relativePath: string;
  url: string;
}
export interface CachedRuntimeArchive extends PublicRuntimeArchive { cachePath: string }
export interface ArchiveFetchOptions {
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
  maxBytes?: number;
}
export function planPublicRuntimeArchives(lock: RuntimeArchiveLock, options?: ArchivePlanOptions): PublicRuntimeArchive[];
export function publicRuntimePackageSources(archives: PublicRuntimeArchive[]): Record<string, string>;
export function cachePublicRuntimeArchives(plan: PublicRuntimeArchive[], cache: string, options?: ArchiveFetchOptions): Promise<CachedRuntimeArchive[]>;
export function stagePublicRuntimeArchives(archives: CachedRuntimeArchive[], runtime: string): Promise<void>;

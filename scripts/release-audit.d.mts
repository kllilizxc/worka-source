export interface ReleaseAuditOptions {
  /** Exact staged file hashes for the selected bundled desktop in a root archive. */
  expectedTemplateFiles?: Record<string, string>;
  workaRoot?: boolean;
  allowDependencies?: boolean;
  /** Permit contained build-time junctions in a Windows runtime; never for packaged output. */
  preparedWindowsRuntime?: boolean;
  internalTemplates?: boolean;
  trustedWechatRuntimeSha256?: string;
}
export function auditReleasePayload(target: string, options?: ReleaseAuditOptions): Promise<{files: number; archives: number; bytes: number}>;
export function stripReleaseMaps(root: string): Promise<void>;

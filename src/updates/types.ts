export type UpdateStatus = 'checking' | 'current' | 'available' | 'diverged' | 'unknown' | 'queued' | 'updating' | 'needs-input' | 'completed' | 'failed' | 'interrupted' | 'paused' | 'no-source';
export interface RepositorySource { repository: string; ref?: string; pinned?: boolean; trackTags?: true }
export interface UpdateConfig {
  registry: string;
  packageName: string;
  github: string;
  workaRepository: string;
  repositories: Record<string, RepositorySource>;
  autoUpdate?: boolean;
}
export interface PendingUpdatePermissions {
  hash: string;
  capabilities: string[];
  providers: import('../provider-dependencies').ProviderPlan[];
}
export interface RemoteUpdateFact {
  sourceKey: string;
  checkedCommit?: string;
  baseSourceHash?: string;
  target?: string;
  targetSourceHash?: string;
  ref?: string;
  removedTag?: string;
  versionRelation?: import('./git-version').GitVersionRelation;
  draftCustomized?: boolean;
  checkedCodeVersion?: string;
  checkedAt: number;
}
export interface UpdateCheckError {
  sourceKey: string;
  error: string;
  checkedAt: number;
}
export interface RemoteUpdateCache {
  facts: Record<string, RemoteUpdateFact>;
  checkedAt?: number;
}
export interface UpdateItem {
  id: string; name: string; kind: 'note' | 'mascot' | 'plugin'; status: UpdateStatus;
  plugin?: { packageName: string; directory: string; entryIds: string[]; registry: boolean; hostManaged: boolean; managedProvider?: boolean;
    /** Historical source baseline for discovery, not the actual package version or current working tree. */
    originCommit?: string };
  /** Actual shared provider installation; discovery never chooses another version implicitly. */
  provider?: { version: string; integrity: string; source?: string; consumers: string[] };
  capabilities?: string[];
  icon?: import("@dsh-workbench/runtime/internal").NoteIcon;
  publication?: boolean;
  /** True when local source differs from the installed baseline; branch/official notes skip routine updates while tag subscribers merge. */
  customized?: boolean;
  installedSourceHash?: string;
  activeSourceHash?: string;
  /** Preserve failed official inventory identity even when no bundled target can be loaded. */
  inventoryFailure?: 'official';
  /** Official template identity and immutable bundled-source snapshot. No Git required. */
  official?: { key: string; directory: string; baseDirectory?: string };
  current?: string; target?: string; source?: RepositorySource; template?: string;
  versionRelation?: import('./git-version').GitVersionRelation;
  /** A higher stable release is available after the original installed tag was deleted. */
  removedTag?: string;
  error?: string; checkedAt?: number; activeVersion?: string;
}
export interface UpdateEntry extends UpdateItem {
  stage?: string;
  /** Authored hash of the pinned target before merging or adapting the candidate. */
  targetSourceHash?: string;
  baseSourceHash?: string;
  baseVersion?: string;
  recoveryPath?: string;
  detail?: string;
  preparedPath?: string;
  candidate?: { authorVersion?: string; directory: string; version: string; sourceVersion: string; outputDirectory: string; viewEntry?: string; actionsEntry?: string; capabilityAbi?: number };
  requiresAdaptation?: boolean;
  adaptationAttempted?: boolean;
  diagnostics?: string;
  pendingPermissions?: PendingUpdatePermissions;
  approvedPermissionHash?: string;
  declinedPermissionHash?: string;
}
export interface UpdateRoundExecution {
  requestId: string;
  generation: number;
  status: 'active' | 'settled';
  prompt: string;
  createdAt: number;
  itemIds: string[];
  expiresAt?: number;
}
export interface UpdateRound {
  id: string; sessionId?: string; runId?: string; desktopId?: string;
  phase: 'active' | 'interrupted' | 'finished'; createdAt: number;
  config: UpdateConfig; items: UpdateEntry[];
  execution?: UpdateRoundExecution;
  schemaVersion?: 2;
  paused?: boolean;
}
export interface UpdateState {
  config: UpdateConfig;
  items: UpdateItem[];
  round?: UpdateRound;
  checking: boolean;
  checkedAt?: number;
  interactions?: import('../harness').Interaction[];
  sessionStatus?: 'approval' | 'needs-input' | 'running' | 'idle';
}
export type UpdateView = UpdateState;

export type CandidateBuild = NonNullable<UpdateEntry['candidate']>;

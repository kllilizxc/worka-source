import type { NoteIcon } from '@dsh-workbench/runtime/internal';
import type { MarketEntry } from './catalog';
import type { PublicationSource } from '../updates/publication-source';
import type { ProviderPlan } from '../provider-dependencies';
export type { ContributionFileChange, ContributionHunk, ContributionInspection, ContributionSelection } from './contributions';
export type PublicationDestination = 'release' | 'fork' | 'contribute';
export interface PublicationUpstream { repository: string; path: string; commit: string; own?: boolean }
export interface PublicationTarget {
  kind: import('./catalog').MarketKind; objectId:string; name:string; icon?:NoteIcon|null;
  /** Prefilled listing text. */ description?:string;
  /** Released source that can be submitted separately to the directory. */ repository?:string;
  path?: string;
  /** Installed upstream origin when this object came from a repository. */ upstream?: PublicationUpstream;
  /** Repository where this local profile already published this object. */ publishedRepository?: string;
}
export interface PublicationJob extends PublicationTarget {
  id:string; status:'draft'|'running'|'failed'|'interrupted'|'published'; stage:string;
  destination?: PublicationDestination;
  replacement?:PublicationReplacement|null; acceptedReplacement?:string;
  repository?:string; path?:string; source?:string; prUrl?:string; prNumber?:number; error?:string;
  authorization?:import('../github-repository').RepositoryAuthorization; createdAt:number; updatedAt:number;
}
export interface PublicationReplacement { marketId:string; version:string; commit:string }
export interface PublicationPreview extends PublicationTarget {
  destination?: PublicationDestination;
  replacement?:PublicationReplacement;
  id:string; description:string; version:string; repository?:string; path?:string; createPrivate:boolean;
  files:{path:string;size:number;sha256:string}[]; createdAt:number; job?:PublicationJob;
}
export interface MarketInstance { followingPaused?: boolean; noteId: string; name: string; icon?: NoteIcon | null; desktopId?: string; desktopName: string; desktopArchived: boolean; archived: boolean; source: string; path: string }
export interface MarketView { entries: MarketEntry[]; instances: MarketInstance[]; fetchedAt?: number; refreshing: boolean; authorization?: import('../github-repository').RepositoryAuthorization; error?: string }
export interface DesktopMarketPreview {
  requestedSource: string; path?:string; version?:string; review: string;
  source: string; name: string; readme: string; notes: {key: string; name: string; version?:string; error?:string}[]; relations: {key: string; name: string}[];
  origin: NoteImportPreview['origin'];
}
export interface NoteImportPreview {
  id: string; source: string; path?:string; version?:string; name: string; scenarios?: string; icon?: NoteIcon | null;
  readme: string; requiredConfig: string[]; requiredConfigKnown?: boolean; onboarding?: { title: string; description: string; steps: string[] };
  origin: Omit<PublicationSource, 'schemaVersion' | 'kind' | 'capabilities'>; createdAt: number;
  /** Immutable downloaded files for this exact repository, folder and commit. */
  sourceKey: string;
  /** Account setup can be needed even when the provider software is already installed. */
  usesProviders?: boolean;
  /** Current local install plan, separate from the immutable publication cache. */
  providerPlan?: ProviderPlan[];
  providerPlanHash?: string;
  /** Present when the publication's prebuilt ABI differs from the host and needs an AI upgrade after import. */
  compatibilityWarning?: string;
}
export interface NoteImportJob {
  cleanupPending?: boolean;
  initializeOnInstall?: boolean; needsSetup?: boolean; followingPaused?: boolean;
  requestId: string; previewId: string; desktopId: string; source: string; path?:string; name: string;
  status: 'running' | 'completed' | 'failed' | 'interrupted'; stage: string;
  noteId?: string; prepared?: boolean; error?: string; missingConfig?: string[];
  providerPlanHash?: string;
  providerPlan?: ProviderPlan[];
  /** Exact publication used when refreshing a failed job's dependency review. */
  pinnedSource?: string;
  /** The agent session started once to fix an install that would not activate. */
  repairSessionId?: string;
  createdAt: number; updatedAt: number;
}

export interface MarketLinkChoice {
  kind: import('./catalog').MarketKind;
  path: string;
  source: string;
  choicePath?: string;
  name: string;
  description?: string;
  version?: string;
}
export type MarketLinkResolution =
  | { kind: 'note'; preview: NoteImportPreview }
  | { kind: 'desktop'; preview: DesktopMarketPreview }
  | { kind: 'mascot'; source: string; path?: string; pack: import('../shared/mascot/pack').MascotPackListing }
  | { kind: 'choices'; source: string; commit: string; choices: MarketLinkChoice[] };

export const PRIVATE_MEMBER_REASON = '便笺仓库为私有或无法确认公开。请嵌入当前副本，或将便笺仓库设为公开后重试。';

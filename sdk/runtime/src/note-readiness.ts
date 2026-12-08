import {normalizeLocale} from './locale';
/** Host prerequisites only. Configured does not mean authenticated or synchronized. */
export interface OnboardingCopy {
  title: string;
  description: string;
  steps: string[];
}
export interface NoteOnboarding extends OnboardingCopy {
  /** Authored translations; never translate stored user content. */
  locales?: Record<string, OnboardingCopy>;
}
export function localizeOnboarding(value: NoteOnboarding | undefined, requested: string): OnboardingCopy | undefined {
  let locale = normalizeLocale(requested) ?? '';
  while (locale) {
    if (value?.locales && Object.hasOwn(value.locales,locale)) return value.locales[locale];
    const separator = locale.lastIndexOf('-');
    locale = separator < 0 ? '' : locale.slice(0,separator);
  }
  return value;
}
export interface NoteReadiness {
  noteId: string;
  name: string;
  missingConfig: string[];
  missingCapabilities: string[];
  /** Non-blocking external path/note bindings not yet populated on this host. */
  missingBindings?: string[];
  bindings?: Record<string, import('./bindings').BindingContract>;
  /** The published view was restored, but its provider could not be restored. */
  providerRestoreError?: string;
  paused: boolean;
  desktopPaused: boolean;
  onboarding?: NoteOnboarding;
  /** Host-owned first-use facts. They never prevent backend queries or actions. */
  initialization?: NoteInitialization;
  /** Only explicitly required connections participate in first-use admission. */
  prerequisites?: NotePrerequisite[];
  /** Opaque host digest of local configuration and declared first-use requirements. */
  initializationFingerprint?: string;
  relations: Array<{id:string;name:string;nodeIds:string[];enabled:boolean}>;
}

/** Existing provider status resources required before first use; optional features are omitted. */
export interface NotePrerequisiteRequest {
  name: string;
  /** Name in this note's config.connections, shared with normal provider calls. */
  connection?: string;
  /** Keep local content usable while setting up this explicitly shared connection. */
  optional?: true;
  input?: import('./types').JsonValue;
}

/** A provider reports its existing facts; this is not an author setup callback. */
export interface NotePrerequisite {
  /** In-flight provider command, owned and cancellable by the host. */
  executionId?: string;
  key: string;
  label: string;
  /** The declared status observation and its installed provider's preparation capability. */
  request?: NotePrerequisiteRequest;
  initializable?: boolean;
  status: 'required' | 'unverified' | 'verified';
  optional?: boolean;
  /** Saved host binding. Configuration is unknown until its provider reports it. */
  connection?: {provider: string; connectionId: string; desktopId?: string; configured?: boolean};
  /** Evidence supplied by the provider for this caller and current connection. */
  verifiedAt?: number;
  verification?: string;
  message?: string;
  /** The registered observation failed; this does not mean the provider reported ready=false. */
  observationUnavailable?: boolean;
  /** A previously usable connection needs explicit user recovery; cached views remain usable. */
  recoveryRequired?: boolean;
}

/** Configuration and verification facts; progress and questions stay in the ordinary conversation. */
export interface NoteInitialization {
  state: 'available' | 'required' | 'unverified' | 'verified';
  blocked: boolean;
  sessionId?: string;
  message?: string;
  verifiedAt?: number;
  verification?: string;
}

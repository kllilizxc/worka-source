import type { SessionFace } from '@deepseek-ai/dsh-api-session-controller/client';
import type { InputSubmitMode } from './composer-submission';

/** Worka extension: the native composer still owns drafts, attachments, mode and optimistic echo. */
export type ComposerAdmission = {
  readonly session: SessionFace;
  readonly requestId: string;
  readonly text: string;
  readonly content: Parameters<SessionFace['prompt']>[0];
  readonly mode: InputSubmitMode;
  /** Called only after durable recovery ownership is established, before transport. */
  readonly onDraftPersisted?: () => void;
  readonly signal?: AbortSignal;
  readonly draftAttachments?: readonly { id: string; kind: 'image' | 'file'; file: File }[];
};
/** Presence freezes even the absence of an owner; later registrations cannot claim this send. */
export type ComposerAdmissionHandler = ((submission: ComposerAdmission) => Promise<boolean>) & { readonly preservesDraftUntilReady?: boolean };
export type NativeRetry = { readonly requestId: string; readonly text: string; readonly attachmentIds: readonly string[]; readonly mode: InputSubmitMode };
export type ComposerAdmissionCapture = { readonly admit?: ComposerAdmissionHandler; readonly onDraftPersisted?: () => void; readonly nativeRetry?: NativeRetry };
export interface ComposerAdmissionProvider {
  /** Freeze reading context when a draft starts; content and selection stay owned by the editor. */
  draftChanged?(sessionId: string, active: boolean): void;
  /** Whether this owner currently holds non-empty supplemental content for a session. */
  hasContent?(sessionId: string): boolean;
  /** Changes in supplemental content update the existing composer, without editing its draft. */
  subscribe?(changed: () => void): () => void;
  /** Called synchronously at send start. Return undefined to keep ordinary native admission. */
  capture(sessionId: string): ComposerAdmissionHandler | undefined;
}

/** Only one owner may intercept a session's admission; registration has explicit lifetime. */
export class ComposerAdmissionRegistry {
  private readonly providers = new Set<ComposerAdmissionProvider>();
  private readonly listeners = new Set<() => void>();
  private changed = () => { for (const listener of this.listeners) listener(); };
  register(provider: ComposerAdmissionProvider): () => void {
    if (this.providers.has(provider)) throw new Error('Composer admission owner is already registered');
    const unsubscribe = provider.subscribe?.(this.changed);
    this.providers.add(provider);
    this.changed();
    return () => { if (!this.providers.delete(provider)) return; unsubscribe?.(); this.changed(); };
  }
  hasContent(sessionId: string) { return [...this.providers].some(provider => provider.hasContent?.(sessionId) === true); }
  draftChanged(sessionId: string, active: boolean) { for (const provider of this.providers) provider.draftChanged?.(sessionId, active); }
  content(sessionId: string) {
    return { getSnapshot: () => this.hasContent(sessionId), subscribe: (changed: () => void) => {
      this.listeners.add(changed); return () => { this.listeners.delete(changed); };
    } };
  }
  capture(sessionId: string) {
    const matches = [...this.providers].flatMap(provider => {
      const admit = provider.capture(sessionId);
      return admit ? [admit] : [];
    });
    if (matches.length > 1) throw new Error('Multiple composer admission owners for one session');
    return matches[0];
  }
}

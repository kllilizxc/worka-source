/** Explicit opt-in lifetime contract for a finite file-candidate operation. */
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { FileReferenceCandidate } from '@deepseek-ai/dsh-file-reference/types'

/** Versioned cross-package identity; an ordinary list() does not imply this contract. */
export const FILE_REFERENCE_LIFETIME = Symbol.for('worka.file-reference-lifetime.v1')

export interface FileReferenceOperation {
  /** User-visible completion, which may precede a shared scan or background refresh. */
  readonly result: Promise<FileReferenceCandidate[]>
  /** Fulfills only after every dependency of this operation has stopped being used. */
  readonly drained: Promise<void>
}

export interface FiniteFileReferenceProvider {
  /**
   * Construct synchronously using the Agent's immutable workspace address. After
   * returning, asynchronous work must not use the Agent, Session, or their scoped
   * services: the official factory still owns explicit/whole-host shutdown.
   * The provider must own/drain its I/O independently on unload. Report work
   * started/shared even on cancellation; a rejection is not proof of drain.
   */
  [FILE_REFERENCE_LIFETIME](agent: Agent, query: string, signal: AbortSignal): FileReferenceOperation
}

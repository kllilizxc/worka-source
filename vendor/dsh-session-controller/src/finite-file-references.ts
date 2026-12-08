/** Finite SessionId-addressed discovery, separate from legacy Agent lookup exposure. */
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-file-reference'
import type { FileReferenceCandidate } from '@deepseek-ai/dsh-file-reference/types'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type {} from './index.ts'
import { FILE_REFERENCE_LIFETIME, type FiniteFileReferenceProvider, type FileReferenceOperation } from './file-reference-lifetime.ts'
import { FILE_CANDIDATE_HOST, fileCandidateSchema, type FileCandidateRequest } from './finite-file-reference-protocol.ts'

declare module '@deepseek-ai/cordis' {
  interface Context { finiteSessionFileReferences: FiniteSessionFileReferences }
}

/** Result completion and provider drain have deliberately independent lifetimes. */
export class FiniteSessionFileReferences extends TypertRemoteService {
  static inject = ['fileReferences', 'sessionController', 'typert']
  private readonly shutdown = new AbortController()
  private readonly pending = new Set<Promise<void>>()

  constructor(ctx: Context) {
    super(ctx, 'finiteSessionFileReferences', { namespace: 'finiteFileReferences' })
    ctx.effect(() => ctx.typert.register(FILE_CANDIDATE_HOST), 'file-candidates.contract')
    // Join accepted work on close. Cordis siblings can unload concurrently; the
    // opt-in contract therefore also requires provider-owned I/O independent
    // of Agent/Session scope after construction. No unsafe drain timeout.
    ctx.effect(() => async () => {
      this.shutdown.abort(new Error('File candidate service is closing'))
      await Promise.all([...this.pending])
    }, 'file-candidates.drain')
  }

  @Remote
  list(request: FileCandidateRequest, signal: AbortSignal): Promise<FileReferenceCandidate[]> {
    this.shutdown.signal.throwIfAborted()
    signal.throwIfAborted()
    const combined = AbortSignal.any([signal, this.shutdown.signal])
    const response = Promise.withResolvers<FileReferenceCandidate[]>()
    const abort = () => { response.reject(combined.reason) }
    combined.addEventListener('abort', abort, { once: true })
    const task = this.run(request, combined, response).catch(response.reject)
    this.pending.add(task)
    void task.then(() => { this.pending.delete(task) })
    // A closed picker stops waiting immediately, while run still owns its scan.
    void response.promise.then(() => combined.removeEventListener('abort', abort), () => combined.removeEventListener('abort', abort))
    return response.promise
  }

  private async expose(sessionId: SessionId): Promise<void> {
    const exposed = await this.ctx.sessionController.resolveAgent(sessionId)
    if ('error' in exposed) throw exposed.error
  }

  private async run(
    request: FileCandidateRequest, signal: AbortSignal,
    response: PromiseWithResolvers<FileReferenceCandidate[]>,
  ): Promise<void> {
    using ownership = this.ctx.sessionController.holdAgent(request.sessionId)
    const resolved = await ownership.resolve()
    if ('error' in resolved) throw resolved.error
    signal.throwIfAborted()
    const provider = this.ctx.fileReferences as typeof this.ctx.fileReferences & Partial<FiniteFileReferenceProvider>
    const finite = provider[FILE_REFERENCE_LIFETIME]
    if (typeof finite !== 'function') {
      // Unknown providers have no drain proof. Preserve the legacy safety gate
      // before invoking the same composed provider, without changing its routing.
      await this.expose(request.sessionId)
      response.resolve(fileCandidateSchema.parse(await provider.list(resolved.agent, request.query, signal)))
      return
    }
    let operation: FileReferenceOperation
    try {
      operation = finite.call(provider, resolved.agent, request.query, signal)
      // Observe both halves immediately, even when the other half is malformed.
      void Promise.resolve(operation?.result).catch(() => {})
      void Promise.resolve(operation?.drained).catch(() => {})
      if (!operation || typeof operation.result?.then !== 'function' || typeof operation.drained?.then !== 'function') {
        // An accidentally async factory violates synchronous capture. Observe
        // its rejection and any later-produced halves without adopting it.
        void Promise.resolve(operation).then(value => Promise.allSettled([value?.result, value?.drained]), () => {})
        throw new TypeError('File candidate provider did not return a complete lifetime')
      }
    } catch (error) {
      await this.expose(request.sessionId)
      throw error
    }
    // Copy and validate the path-only result under the borrow. Attach both
    // rejection handlers now, including when a provider rejects drain first.
    const result = Promise.resolve(operation.result).then(value => fileCandidateSchema.parse(value))
    const drained = Promise.resolve(operation.drained).catch(async (error: unknown) => {
      await this.expose(request.sessionId)
      this.ctx.logger.warn(`file-candidates: provider drain failed; retaining Agent: ${String(error)}`)
    })
    void result.then(response.resolve, response.reject)
    await Promise.allSettled([result, drained])
  }
}

/** Page-owned Loader entries; transport-independent reconciliation, retries and code replacement. */
import type { FiberState } from '@deepseek-ai/cordis'
import type { Entry, Loader } from '@deepseek-ai/cordis-plugin-loader'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import { parseBootManifest, readRelease } from './manifest.ts'
import type { BootManifest, ClientModuleLoader } from './manifest.ts'
import { ReleaseChangeGate, type ClientReleaseChange } from './release-change.ts'
import { notifySubscribers } from './notify.ts'
import { removeOwnedStyles, tearDownEntryFiber } from './entry-lifecycle.ts'
import { allowedEntryIds, requiredEntryIds, type ClientBootPolicy } from './boot-policy.ts'

/** Page-local failures do not change the Host's bundle enablement. */
export interface ClientEntryState {
  /** True while a snapshot, retry or code replacement is being applied. */
  readonly syncing: boolean
  /** Package ids and errors from the latest reconciliation. */
  readonly failures: readonly { readonly id: string; readonly message: string; readonly revision?: string }[]
}

/** Module-table capabilities used within serialized entry operations. */
interface ModuleIndex {
  update(manifest: BootManifest, managed: Iterable<string>): void
  invalidateForReplacement(id: string, rev: string): void
  prune(roots: Iterable<string>): void
}

/** Numeric values mirror Cordis's const enum, which bundle loaders cannot import as a runtime object. */
const ACTIVE = 2 as FiberState.ACTIVE
const FAILED = 3 as FiberState.FAILED

/** A hostile thrown value must not break the failure-reporting queue itself. */
function describeFailure(error: unknown): string {
  try { return String(error) } catch { return 'Unprintable plugin failure' }
}

/** Revisions and requests identify desired code; URLs only select its immutable delivery resource. */
function entryTargets(manifest: BootManifest): string {
  return JSON.stringify(manifest.modules.map(row => [row.id, row.rev, row.inject, row.external]))
}

/** Manages only entries created from the Host manifest; other Loader contributors retain ownership. */
export class ClientEntries {
  /** Stable observable consumed by page diagnostics through the renderer's injected hook. */
  readonly state: ObservableSnapshot<ClientEntryState> = {
    getSnapshot: () => this.snapshot,
    subscribe: (listener) => {
      this.listeners.add(listener)
      return () => { this.listeners.delete(listener) }
    },
  }
  // The modules bootstrap factory cannot request platform libraries before the shell supplies its seed.
  private snapshot: ClientEntryState = { syncing: false, failures: [] }
  private readonly listeners = new Set<() => void>()
  /** Admits only Host graphs of the page's boot release. */
  private readonly release: ReleaseChangeGate
  private readonly managed = new Map<string, Entry>()
  private readonly revisions = new Map<string, string>()
  private loader: Loader | undefined
  private queue: Promise<void> = Promise.resolve()
  private desired: BootManifest
  private generation = 0
  private stopped = false
  private policy: ClientBootPolicy | undefined
  private optionalStarted = false
  private optionalTimer: ReturnType<typeof setTimeout> | undefined

  /**
   * Construct the page controller before Cordis boot.
   * @param modules - Module arrival and materialization owner.
   * @param index - Private descriptor replacement and unused-module cleanup.
   */
  constructor(private readonly modules: ClientModuleLoader, private readonly index: ModuleIndex) {
    this.desired = modules.manifest
    this.release = new ReleaseChangeGate(modules.manifest.release)
  }

  /** Host release change to announce; undefined while the Host serves the page's boot release or a dismissed one. */
  get releaseChange(): ObservableSnapshot<ClientReleaseChange | undefined> {
    return this.release.change
  }

  /** Stop announcing the connected Host's release; updates stay paused until the Host returns to the boot release or the page reloads. */
  dismissRelease(): void {
    this.release.dismiss()
  }

  /**
   * Create the initial roster and retain its entry identities for subsequent reconciliation.
   * @param loader - Page Loader, already configured with the module system.
   * @param manifest - Initial roster audited by the boot caller.
   * @returns after initial entries and their activation settle; boot owns its activation audit.
   */
  start(loader: Loader, manifest: BootManifest, policy?: ClientBootPolicy): Promise<void> {
    if (this.loader !== undefined) throw new Error('client-modules: entries already started')
    this.loader = loader
    this.policy = policy === undefined ? undefined : {
      ...policy,
      required: [...policy.required],
      ...(policy.excluded ? { excluded: [...policy.excluded] } : {}),
    }
    this.desired = manifest
    loader.ctx.effect(() => () => {
      this.stopped = true
      if (this.optionalTimer !== undefined) clearTimeout(this.optionalTimer)
      this.generation++
      return this.queue
    }, 'client-modules: entry reconciliation')
    return this.enqueue(async () => {
      this.publish({ syncing: true, failures: [] })
      // Keep the boot roster fixed even if a newer graph arrives during startup.
      // All creates must settle before the queue admits reconciliation/teardown.
      const required = requiredEntryIds(manifest, this.policy)
      const roster = manifest.plugins.filter(row => required.has(row.id))
      const results = await Promise.allSettled(roster.map(({ id }) => this.create(loader, id)))
      const errors: unknown[] = []
      const failures: { id: string; message: string; revision?: string }[] = []
      results.forEach((result, index) => {
        if (result.status !== 'rejected') return
        errors.push(result.reason)
        const id = roster[index]!.id
        failures.push({ id, message: describeFailure(result.reason), revision: manifest.modules.find(row => row.id === id)?.rev })
      })
      let settlementFailed = false
      try { await loader.await() } catch (error) {
        settlementFailed = true
        errors.push(error)
        failures.push({ id: 'graph', message: describeFailure(error) })
      }
      for (const row of manifest.modules) if (required.has(row.id)) this.revisions.set(row.id, row.rev)
      await this.collectFailures(failures, manifest)
      this.publish({ syncing: false, failures })
      // Legacy callers keep strict creation failure. Application policy is audited
      // by assertReady(); a Loader failure itself is never optional.
      if (settlementFailed || (this.policy === undefined && errors.length)) throw new AggregateError(errors,
        `client-modules: initial entries failed: ${failures.map(failure => `${failure.id}: ${failure.message}`).join('; ')}`)
    })
  }

  /** Audit actual required fibers; only then admit optional work after the shell mounts. */
  assertReady(): void {
    const loader = this.loader
    if (loader === undefined || this.stopped) throw new Error('client-modules: no running client')
    const required = requiredEntryIds(this.desired, this.policy)
    const entries = new Map([...loader.entries()].map(entry => [entry.options.name, entry]))
    const failures: string[] = []
    const graphFailure = this.snapshot.failures.find(failure => failure.id === 'graph')
    if (graphFailure) failures.push(graphFailure.message)
    for (const id of required) {
      const entry = entries.get(id)
      const failure = this.snapshot.failures.find(item => item.id === id)
      if (entry?.fiber?.state === ACTIVE && failure === undefined) continue
      const detail = failure?.message
        ?? this.modules.importError?.(id)?.message
        ?? (entry === undefined ? 'missing required entry' : 'not active')
      const revision = this.desired.modules.find(row => row.id === id)?.rev
      failures.push(`${id}${revision ? `@${revision}` : ''}: ${detail}`)
    }
    if (failures.length) throw new Error(`web boot: required entries did not activate\n${failures.join('\n')}`)
    if (this.policy === undefined || this.policy.basicMode || this.optionalStarted || this.optionalTimer !== undefined) return
    // The shell's final loader.await() and required audit must finish before
    // an optional async apply can join the loader's task set.
    this.optionalTimer = setTimeout(() => {
      this.optionalTimer = undefined
      if (this.stopped) return
      this.optionalStarted = true
      void this.enqueue(() => this.reconcile(this.generation)).catch(() => {})
    }, 0)
  }

  private allowedIds(manifest: BootManifest): Set<string> {
    return this.policy === undefined || (this.optionalStarted && !this.policy.basicMode)
      ? allowedEntryIds(manifest, this.policy) : requiredEntryIds(manifest, this.policy)
  }

  /** Read only settled failed fibers; awaiting a pending fiber could block healthy siblings. */
  private async collectFailures(
    failures: { id: string; message: string; revision?: string }[], manifest: BootManifest,
  ): Promise<void> {
    for (const [id, entry] of this.managed) {
      if (failures.some(failure => failure.id === id) || entry.fiber?.state === ACTIVE) continue
      let message = this.modules.importError?.(id)?.message ?? 'waiting for activation'
      if (entry.fiber === undefined) message = this.modules.importError?.(id)?.message ?? 'import failed (see console)'
      else if (entry.fiber.state === FAILED) {
        try { await entry.fiber.await(); message = 'activation failed' } catch (error) { message = describeFailure(error) }
      }
      failures.push({ id, message, revision: manifest.modules.find(row => row.id === id)?.rev })
    }
  }

  /**
   * Validate and apply the latest full Host graph. Changed targets cancel obsolete mounts; identical targets share pending loads.
   * The release is compared before the rest of the graph is validated: a graph of another release, including one whose
   * format this page cannot read, is not applied and {@link releaseChange} announces it.
   * @param graph - JSON-decoded graph received from the Host.
   * @returns after the queued reconciliation, or at once for another release; per-package failures remain available in {@link state}.
   */
  sync(graph: unknown): Promise<void> {
    if (this.stopped || !this.release.observe(readRelease(graph))) return Promise.resolve()
    const manifest = parseBootManifest(graph)
    // A graph replay is not an instruction to execute the same broken code again.
    // Explicit retry(), a changed graph or code replacement remains available.
    if (manifest.rev === this.desired.rev && entryTargets(manifest) === entryTargets(this.desired)) return this.queue
    if (entryTargets(manifest) !== entryTargets(this.desired)) this.generation++
    this.desired = manifest
    const generation = this.generation
    return this.enqueue(() => this.reconcile(generation))
  }

  /**
   * Retry failed entries against the latest graph, including an unchanged revision.
   * @returns after retry settlement, with remaining errors in {@link state}.
   */
  retry(): Promise<void> {
    if (this.stopped) return Promise.resolve()
    const generation = ++this.generation
    return this.enqueue(() => this.reconcile(generation, true))
  }

  /**
   * Replace one entry's code in the same queue as graph updates; duplicate revisions are ignored.
   * Entries missing after a failed import are reconciled; bootstrap replacement fails before teardown.
   * Ignored while the connected Host serves another release than the page's boot release.
   * @param id - Package id from a rebuilt frame.
   * @param rev - Opaque revision selecting the rebuilt artifact.
   * @returns after queued work; replacement errors reject, while per-package reconciliation errors remain in {@link state}.
   */
  reload(id: string, rev: string): Promise<void> {
    if (this.stopped || !this.release.matches || !this.allowedIds(this.desired).has(id)) return Promise.resolve()
    this.desired = {
      ...this.desired,
      modules: this.desired.modules.map(row => row.id === id ? { ...row, rev } : row),
    }
    return this.enqueue(async () => {
      const desired = this.desired.modules.find(row => row.id === id)
      if (this.stopped || desired === undefined) return
      const entry = this.managed.get(id)
      if (entry === undefined) {
        this.modules.invalidate(id, desired.rev)
        removeOwnedStyles(id)
        await this.reconcile(this.generation)
        return
      }
      if (this.revisions.get(id) === rev) return
      this.publish({ syncing: true, failures: this.snapshot.failures.filter(failure => failure.id !== id) })
      await this.replace(entry, id, rev, this.generation)
      // Replacement reactivates dependents too; their registrations own the visible UI.
      await this.loader!.await()
      this.publish({ syncing: false, failures: this.snapshot.failures })
    }, id)
  }

  private publish(snapshot: ClientEntryState): void {
    if (this.stopped) return
    this.snapshot = snapshot
    notifySubscribers(this.listeners, 'synchronization')
  }

  private enqueue(task: () => Promise<void>, subject = 'graph'): Promise<void> {
    const run = this.queue.then(async () => {
      if (!this.stopped) await task()
    })
    // Each operation reports its own failure; later operations must still run.
    this.queue = run.then(() => undefined, (error: unknown) => {
      this.publish({ syncing: false, failures: [
        ...this.snapshot.failures.filter(failure => failure.id !== subject),
        { id: subject, message: describeFailure(error) },
      ] })
    })
    return run
  }

  private current(generation: number): boolean {
    return !this.stopped && generation === this.generation
  }

  /** Keep ownership even when Loader rejects a module's plugin exports after inserting its entry. */
  private async create(loader: Loader, id: string): Promise<void> {
    const options = { name: id }
    const entryId = loader.ensureId(options)
    try {
      await loader.create(options)
    } finally {
      // create() may fail before inserting the entry. Do not mask that original
      // error with a second resolve() failure, and retain any partially inserted entry.
      const entry = [...loader.entries()].find(candidate => candidate.id === entryId)
      if (entry !== undefined) this.managed.set(id, entry)
    }
  }

  private async replace(entry: Entry, id: string, rev: string, generation: number): Promise<void> {
    this.index.invalidateForReplacement(id, rev)
    await this.modules.prefetch(id)
    if (!this.current(generation)) return
    await tearDownEntryFiber(entry)
    removeOwnedStyles(id)
    if (!this.current(generation)) return
    await this.modules.import(id, '', {})
    if (!this.current(generation)) return
    await entry.refresh()
    await entry.fiber?.await()
    if (entry.fiber === undefined) throw new Error(`client-modules: ${id} import failed (see console)`)
    this.revisions.set(id, rev)
  }

  private async reconcile(generation: number, retry = false): Promise<void> {
    if (!this.current(generation)) return
    const loader = this.loader
    if (loader === undefined) throw new Error('client-modules: entries have not started')
    const manifest = this.desired
    const previousFailures = this.snapshot.failures
    const allowed = this.allowedIds(manifest)
    this.publish({ syncing: true, failures: [] })
    const failures: { id: string; message: string; revision?: string }[] = []
    this.index.update(manifest, this.managed.keys())
    const wanted = allowed
    for (const [id, entry] of this.managed) {
      if (wanted.has(id)) continue
      try {
        const fiber = entry.fiber
        loader.remove(entry.id)
        this.managed.delete(id)
        this.revisions.delete(id)
        // Removed fibers no longer appear in Loader.getTasks().
        while (fiber?.inertia !== undefined) await fiber.inertia
      } catch (error) {
        // A failed disposer cannot skip the remaining removals or new entries.
        failures.push({ id, message: describeFailure(error) })
      }
    }
    for (const row of manifest.modules) {
      if (!this.current(generation)) break
      if (!allowed.has(row.id)) continue
      const entry = this.managed.get(row.id)
      const previousFailure = previousFailures.find(failure => failure.id === row.id && failure.revision === row.rev)
      if (!retry && previousFailure !== undefined && (entry?.fiber === undefined || entry.fiber.state === FAILED)) {
        failures.push(previousFailure); continue
      }
      try {
        if (entry === undefined) {
          await this.modules.prefetch(row.id)
          if (!this.current(generation)) break
          await this.modules.import(row.id, '', {})
          if (!this.current(generation)) break
          await this.create(loader, row.id)
          this.revisions.set(row.id, row.rev)
        } else if (this.revisions.get(row.id) !== row.rev) {
          await this.replace(entry, row.id, row.rev, generation)
        } else if (entry.fiber === undefined) {
          await this.replace(entry, row.id, row.rev, generation)
        } else if (entry.fiber.state === FAILED) {
          entry.fiber.update(entry.options.config)
        }
      } catch (error) {
        failures.push({ id: row.id, message: describeFailure(error), revision: row.rev })
      }
    }
    try { await loader.await() } catch (error) {
      failures.push({ id: 'graph', message: describeFailure(error) })
    }
    await this.collectFailures(failures, manifest)
    this.index.prune([...loader.entries()].map(entry => entry.options.name))
    if (this.current(generation)) this.publish({ syncing: false, failures })
  }
}

/** Idle release policy for Agent handles owned by the Session Controller. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, AgentHandle } from '@deepseek-ai/dsh-agent'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-user-questions'
import type {} from '@deepseek-ai/dsh-goal/types'
import type {} from '@deepseek-ai/dsh-terminal'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import type {} from '@deepseek-ai/dsh-workspace'

type Owned = {
  readonly handle: AgentHandle
  timer?: ReturnType<typeof setTimeout>
  checking?: Promise<void>
  sleeping?: Promise<void>
  /** An unbounded legacy borrower has no release contract. Never guess its lifetime. */
  exposed: boolean
  revision: number
}

/** The factory remains the teardown owner; this owner only releases its own handles. */
export class SessionAgentRetention {
  private readonly owned = new Map<SessionId, Owned>()
  private readonly operations = new Map<SessionId, number>()
  private closed = false

  constructor(private readonly ctx: Context, private readonly idleMs: number) {
    ctx.on('agent/status', ({ agent }) => { this.touch(agent.id) }, { global: true })
    ctx.on('session/event', session => { this.touch(session.id) }, { global: true })
    ctx.on('agent/disposed', ({ agent }) => {
      const entry = this.owned.get(agent.id)
      if (entry?.handle.agent !== agent) return
      clearTimeout(entry.timer)
      // A new resume must await writer/scope disposal, not just the registry edge.
      if (entry.sleeping === undefined) this.owned.delete(agent.id)
    }, { global: true })
    ctx.effect(() => async () => {
      this.closed = true
      for (const entry of this.owned.values()) clearTimeout(entry.timer)
      // The official factory owns shutdown/cancellation. Join our checks and the
      // same memoized disposers, including handles that are already sleeping.
      const results = await Promise.allSettled([...this.owned.values()].map(async entry => {
        await entry.checking
        await entry.handle.dispose()
      }))
      this.owned.clear()
      this.operations.clear()
      const errors = results.flatMap(result => result.status === 'rejected' ? [result.reason] : [])
      if (errors.length > 0) throw new AggregateError(errors, 'Session Controller Agent shutdown failed')
    }, 'session-controller.agent-retention')
  }

  /** Hold a bounded host command, asynchronous admission or live subscription. */
  hold(sessionId: SessionId): Disposable {
    if (this.closed) throw new Error('session-controller is closing')
    this.operations.set(sessionId, (this.operations.get(sessionId) ?? 0) + 1)
    this.touch(sessionId)
    let active = true
    return { [Symbol.dispose]: () => {
      if (!active) return
      active = false
      const remaining = (this.operations.get(sessionId) ?? 1) - 1
      if (remaining === 0) this.operations.delete(sessionId)
      else this.operations.set(sessionId, remaining)
      this.touch(sessionId)
    } }
  }

  /** Await the previous handle's complete teardown before looking up or resuming. */
  async beforeResolve(sessionId: SessionId): Promise<void> {
    await this.owned.get(sessionId)?.sleeping
    if (this.closed) throw new Error('session-controller is closing')
  }

  own(handle: AgentHandle): Agent {
    if (this.closed) {
      void handle.dispose().catch(error => { this.ctx.logger.warn(String(error)) })
      throw new Error('session-controller is closing')
    }
    const current = this.owned.get(handle.agent.id)
    if (current !== undefined) {
      if (current.handle !== handle) throw new Error('duplicate Session Controller Agent owner')
      return handle.agent
    }
    this.owned.set(handle.agent.id, { handle, exposed: false, revision: 0 })
    this.touch(handle.agent.id)
    return handle.agent
  }

  /** Distinguish resident-handle release from removal of the durable conversation. */
  isSleeping(session: Session): boolean {
    const entry = this.owned.get(session.id)
    return entry?.handle.agent.session === session && entry.sleeping !== undefined
  }

  /** Bare legacy/Remote/upload references have no downstream release notification. */
  expose(agent: Agent): void {
    const entry = this.owned.get(agent.id)
    if (entry?.handle.agent !== agent) return
    entry.exposed = true
    clearTimeout(entry.timer)
  }

  private touch(id: SessionId): void {
    const entry = this.owned.get(id)
    if (entry === undefined) return
    entry.revision++
    clearTimeout(entry.timer)
    this.schedule(entry)
  }

  private schedule(entry: Owned): void {
    if (this.closed || this.idleMs <= 0 || entry.exposed || entry.sleeping !== undefined
      || entry.checking !== undefined || this.operations.has(entry.handle.agent.id)) return
    entry.timer = setTimeout(() => {
      entry.timer = undefined
      entry.checking = this.check(entry).catch(error => {
        this.ctx.logger.warn(`session-controller: idle release for "${entry.handle.agent.id}" deferred: ${String(error)}`)
      }).finally(() => {
        entry.checking = undefined
        if (this.owned.get(entry.handle.agent.id) === entry) this.schedule(entry)
      })
    }, this.idleMs)
    entry.timer.unref?.()
  }

  private eligible(entry: Owned, revision: number): boolean {
    const agent = entry.handle.agent
    if (this.closed || entry.exposed || entry.revision !== revision || this.operations.has(agent.id)
      || this.ctx.agents.get(agent.id) !== agent || this.ctx.sessions.get(agent.id) !== agent.session
      || agent.status !== 'idle' || agent.inbox.nextTurn.length > 0 || agent.inbox.nextStep.length > 0) return false
    // Factory/provider teardown may leave the registry entry until writer close.
    // A closing scope must never be reclassified as an owner-initiated sleep.
    try { agent.ctx.fiber.assertActive() } catch { return false }
    const boundary = this.ctx.sessionProjections.stateOf(agent.session, 'turnBoundary')
    if (boundary === undefined || boundary.openTurnStartSeq !== null) return false
    const projections = this.ctx.sessionProjections.snapshot(agent.session, ['userQuestions', 'goal']).values
    if (projections.userQuestions !== undefined && projections.userQuestions.active.length > 0) return false
    // Continuation authority is process-local. Resume intentionally disarms a
    // goal, so an active durable commitment cannot be reclaimed between rounds.
    if (projections.goal?.goal.phase === 'active'
      || this.ctx.sessionProjections.stateOf(agent.session, 'goal')?.failure) return false
    // Persistent shells retain cwd/env and may have an unpublished spawn. This
    // public seam covers the entire spawn-to-close interval, unlike job status.
    const terminalServices = new Set([
      this.ctx.get('terminals'), agent.ctx.get('terminals'),
      this.ctx.get('agentPresets')?.serviceFor(agent, 'terminals'),
    ])
    for (const terminals of terminalServices) {
      if (terminals !== undefined && (typeof terminals.hasOwnerActivity !== 'function'
        || terminals.hasOwnerActivity(agent))) return false
    }
    // Even an idle continuable child still depends on its parent's scoped world.
    if (this.ctx.agents.list().some(child => this.ctx.agents.isOwnedBy(child.id, agent))) return false
    return true
  }

  private async check(entry: Owned): Promise<void> {
    const revision = entry.revision
    if (!this.eligible(entry, revision)) return
    const agent = entry.handle.agent
    let maintenance: Promise<void>
    try {
      // Public status also says idle during maintenance. This synchronous claim
      // proves true quiescence and parks waking input while the flush is pending.
      maintenance = agent.runMaintenance(async () => {
        const activity = await this.ctx.waterfall('workspace/session-activity',
          { sessionId: agent.id }, () => Promise.resolve([]))
        if (activity.length > 0 || !this.eligible(entry, revision)) return
        if (!await this.ctx.sessions.flush(agent.session) || !this.eligible(entry, revision)) return
        // No await between the final check and closing admission. dispose() may
        // cancel this maintenance, but waits for it; never await it from inside.
        const completion = Promise.withResolvers<void>()
        entry.sleeping = completion.promise
        void entry.handle.dispose().then(completion.resolve, completion.reject)
        void completion.promise.finally(() => {
          if (this.owned.get(agent.id) === entry) this.owned.delete(agent.id)
        }).catch(() => {})
      })
    } catch {
      // Another maintenance task owns the apparently-idle Agent. Leave it alone.
      return
    }
    await maintenance
    await entry.sleeping
  }
}

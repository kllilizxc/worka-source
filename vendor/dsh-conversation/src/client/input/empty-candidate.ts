/** A host proposal is display-only until the resident composer's own send gesture. */
export interface EmptyDraftCandidate {
  readonly id: string
  readonly text: string
  readonly sessionId: string
  /** Changes only when the proposal's evidence or addressed objects change. */
  readonly revision: string
  readonly validUntil?: number
  /** Freeze host admission metadata. False revokes a proposal that is no longer current. */
  readonly consume: () => boolean
  readonly shown?: () => void
  readonly suppressed?: () => void
  /** Explicit user dismissal, distinct from temporary suppression while typing. */
  readonly dismissed?: () => void
}

export interface CandidateEligibility {
  readonly scope: string
  readonly empty: boolean
  readonly available: boolean
  readonly focused: boolean
  readonly paused?: boolean
}

/** Focus does not own an empty draft; authored content and explicit gestures do. */
export class EmptyCandidateController {
  private scope = ''
  private offered = ''
  private candidate: EmptyDraftCandidate | undefined
  private suppression: EmptyDraftCandidate | undefined
  private dismissal: EmptyDraftCandidate | undefined
  private painted = ''
  private enter = ''
  private entering = false
  private readonly consumed = new Set<string>()
  private key(value: EmptyDraftCandidate) { return JSON.stringify([value.sessionId, value.id, value.revision, value.text, value.validUntil]) }

  update(next: EmptyDraftCandidate | undefined, state: CandidateEligibility): EmptyDraftCandidate | undefined {
    if (state.scope !== this.scope) {
      this.scope = state.scope; this.offered = ''; this.candidate = undefined; this.painted = ''; this.endEnter()
    }
    const key = next && next.sessionId === state.scope ? this.key(next) : ''
    // Authored input takes precedence, but clearing it may show the same
    // still-current suggestion again. Only sending or explicit dismissal
    // permanently consumes a suggestion.
    if (!state.empty) this.defer()
    this.offered = key
    const eligible = key && state.empty && state.available && !state.paused && !this.consumed.has(key)
    const previous = this.candidate && this.key(this.candidate)
    if (!eligible || !next) this.candidate = undefined
    else if (previous !== key) this.candidate = next
    // Evidence changes and withdrawal revoke immediately, including under focus.
    if (!this.candidate || this.key(this.candidate) !== previous) { this.painted = ''; this.enter = '' }
    return this.candidate
  }

  /** Editing or composing hides a painted candidate without dismissing it. */
  defer() { this.hide() }
  /** Explicit dismissal permanently consumes the current candidate. */
  suppress() {
    if (this.offered) this.consumed.add(this.offered)
    this.hide()
  }
  dismiss() {
    if (this.candidate && this.painted === this.key(this.candidate)) this.dismissal = this.candidate
    this.suppress()
  }
  private hide() {
    if (this.candidate && this.painted === this.key(this.candidate)) this.suppression = this.candidate
    this.candidate = undefined; this.painted = ''; this.enter = ''
  }

  /** Reporting follows the committed render, never a render-time callback. */
  reportSuppression() {
    const value = this.suppression
    this.suppression = undefined
    value?.suppressed?.()
    const dismissed = this.dismissal
    this.dismissal = undefined
    dismissed?.dismissed?.()
  }

  /** Called by the view only after the candidate has survived a rendered frame. */
  didPaint(expected: EmptyDraftCandidate): boolean {
    if (!this.candidate || this.key(this.candidate) !== this.key(expected)) return false
    this.painted = this.key(expected)
    return true
  }

  /** Right Arrow may complete only the exact candidate already painted. */
  isPainted(expected: EmptyDraftCandidate): boolean {
    return Boolean(this.candidate && this.painted === this.key(expected)
      && this.key(this.candidate) === this.painted)
  }
  /** Capture once at the start of Enter; key repeats cannot adopt a late arrival. */
  beginEnter() { this.enter = this.painted; this.entering = true }
  endEnter() { this.enter = ''; this.entering = false }
  get enterInProgress() { return this.entering }
  canEnter(expected: EmptyDraftCandidate): boolean {
    return Boolean(this.enter && this.enter === this.painted && this.enter === this.key(expected))
  }

  take(expected: EmptyDraftCandidate): EmptyDraftCandidate | undefined {
    if (!this.candidate || this.key(this.candidate) !== this.key(expected)) return undefined
    const candidate = this.candidate
    this.consumed.add(this.key(candidate)); this.candidate = undefined; this.painted = ''
    return candidate
  }
}

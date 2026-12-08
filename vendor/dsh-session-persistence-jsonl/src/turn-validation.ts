import { SessionFormatError, SessionFormatUnsupportedMigrationError } from '@deepseek-ai/dsh-session-format'
import { KNOWN_SESSION_EVENT_TYPES, type SessionEvent } from '@deepseek-ai/dsh-session'
import { assertV4RowAdmission } from '@deepseek-ai/dsh-session-format-v3-to-v4'
import { isInformationalEvent } from './extension-events.ts'

/** Durable native turn coordinates after the last committed event. */
export interface TurnValidationState {
  readonly turn: number | null
  readonly step: number | null
  readonly nextTurn: number
  readonly nextStep: number
}

export function initialTurnValidationState(): TurnValidationState {
  return { turn: null, step: null, nextTurn: 1, nextStep: 1 }
}

/** Validate a complete candidate batch without mutating the committed state. */
export function validateTurnBatch(initial: TurnValidationState, events: readonly SessionEvent[]): TurnValidationState {
  let { turn, step, nextTurn, nextStep } = initial
  for (const event of events) {
    if (!KNOWN_SESSION_EVENT_TYPES.has(event.type) && !isInformationalEvent(event.type)
      && !('ignorable' in event && event.ignorable === true)) {
      throw new SessionFormatUnsupportedMigrationError(`format v4 contains unknown event type ${JSON.stringify(event.type)} at seq ${event.seq}`)
    }
    assertV4RowAdmission(event, KNOWN_SESSION_EVENT_TYPES)
    switch (event.type) {
      case 'turn/start':
        if (turn !== null || event.data.turn !== nextTurn) throw new SessionFormatError('turn/start does not open the expected turn')
        turn = nextTurn; nextStep = 1
        break
      case 'turn/end':
        if (turn === null || event.data.turn !== turn || step !== null) throw new SessionFormatError('turn/end does not match the open turn with no open step')
        turn = null; nextTurn++
        break
      case 'step/start':
        if (turn === null || event.data.turn !== turn || step !== null || event.data.step !== nextStep) throw new SessionFormatError('step/start does not match the open turn and next step')
        step = nextStep
        break
      case 'step/end':
        if (turn === null || step === null || event.data.turn !== turn || event.data.step !== step) throw new SessionFormatError('step/end does not match an open turn and step')
        step = null; nextStep++
        break
      case 'system/message':
      case 'developer/message':
      case 'assistant/attempt':
      case 'assistant/message':
      case 'tool/call':
        if (turn === null || step === null || event.data.turn !== turn || event.data.step !== step) throw new SessionFormatError(`${event.type} does not match an open turn and step`)
        break
      case 'tool/result':
        if (event.surfaceOp !== 'append') {
          if (turn === null) throw new SessionFormatError('tool/result is outside an open turn')
        } else if (turn === null || step === null || event.data.turn !== turn || event.data.step !== step) {
          throw new SessionFormatError('tool/result does not match an open turn and step')
        }
        break
    }
  }
  return { turn, step, nextTurn, nextStep }
}

/** Maps ordinary message occurrences to Desktop product events. */
import type { Context } from '@deepseek-ai/cordis'
import type { AnalyticsPreset } from '@deepseek-ai/dsh-client-product-analytics/client'
import type { MessageSubmission } from '../contract/composer-submission.ts'

/** Keep custom preset identifiers local, matching the upstream analytics vocabulary. */
function analyticsPreset(id: string): AnalyticsPreset | 'other' {
  switch (id) {
    case 'cordis': return 'creator'
    case 'ptc': return 'ptc'
    case 'minimal': return 'minimal'
    case 'standard': return 'standard'
    default: return 'other'
  }
}

/**
 * Report the original message occurrence without reading newer Session facts.
 * @param ctx - client context.
 * @param submission - original occurrence and Session snapshot.
 */
export function reportMessageSubmission(ctx: Context, submission: MessageSubmission): void {
  const { state, timestamp, mode } = submission
  if (state === undefined) return
  const model = state.model
  ctx.get('productAnalytics')?.track('send_button_click', {
    ...state.sessionId === undefined ? {} : { session_id: state.sessionId },
    ...model === undefined ? {} : { model_name: `${model.provider}/${model.name}`, ...model.effort === undefined ? {} : { thinking_effort: model.effort } },
    run_mode: state.runMode,
    msg_type: state.running ? mode : 'default',
    is_new_session: state.newSession,
    ...state.agentPreset === undefined ? {} : { agent_preset: analyticsPreset(state.agentPreset) },
  }, timestamp)
}

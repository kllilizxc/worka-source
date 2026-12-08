import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-llm';

/** Use the native model dispatch boundary for this process only. No credential,
 * provider, session, or durable background policy is changed. */
export function installDiagnosticModelGuard(ctx: Context): () => void {
  return ctx.on('llm/stream', () => {
    throw new Error('Worka diagnostic startup disables model calls; restart normally to resume');
  }, { global: true, prepend: true });
}

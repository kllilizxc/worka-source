import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-sandbox-policy';
import type { ApprovalRequest } from '@deepseek-ai/dsh-user-approval';

/** All Worka operations inherit the current native policy; there is no per-method whitelist. */
export async function approveWorkbenchOperation(
  ctx: Pick<Context, 'sandboxPolicy' | 'approval'>,
  request: ApprovalRequest,
): Promise<boolean> {
  request.signal?.throwIfAborted();
  const { session } = request.agent;
  if (request.toolName !== 'workbench.external-effect' && ctx.sandboxPolicy.resolve({ session }).mode === 'danger-full-access'
    && (ctx.approval.overrideOf(session) ?? ctx.approval.config.policy) === 'never') return true;
  const outcome = await ctx.approval.request(request);
  request.signal?.throwIfAborted();
  return outcome === 'allowed-once';
}

/** An absent answerer yields a reviewable proposal; an explicit decline stays declined. */
export async function approveExternalWorkbenchOperation(
  ctx: Pick<Context, 'approval'>, request: ApprovalRequest,
): Promise<boolean | 'unavailable'> {
  request.signal?.throwIfAborted();
  const {session} = request.agent;
  // Native `never` does not call an answerer, so no live question can be shown.
  if ((ctx.approval.overrideOf(session) ?? ctx.approval.config.policy ?? 'ask') === 'never') return 'unavailable';
  const outcome = await ctx.approval.request(request);
  request.signal?.throwIfAborted();
  return outcome === 'allowed-once' ? true : outcome === 'unavailable' ? 'unavailable' : false;
}

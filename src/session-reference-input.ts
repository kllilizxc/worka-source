import type { UserMessage } from '@deepseek-ai/dsh-llm';
import type { CoreStore } from './core/store';
import { readReferenceSubmission } from './application/conversation-references';
import { sessionParentId } from './service-helpers';

type Core = Pick<CoreStore, 'getSession' | 'getExecution' | 'getExecutionReceipt' | 'readRecord'>;
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const textParts = (message: UserMessage) => message.content.filter(part => part.type === 'text').map(part => part.text).join('\n');

/** Recover only user-authored text, using durable host provenance for composed prompts. */
export async function resolveReferenceInput(core: Core, sessionId: string, message: UserMessage): Promise<{ text: string; locale?: string } | undefined> {
  if (message.source.kind !== 'user' || !('rpcId' in message.source) || !message.source.rpcId) return;
  const requestId = String(message.source.rpcId);
  const session = (await core.getSession(sessionId))?.value;
  if (!session || session.purpose) return;
  // Discovered children inherit their scope but not the parent's maintenance
  // purpose. Apply the same exclusion to their complete registered lineage.
  const seen = new Set([sessionId]);
  let parentId = sessionParentId(session);
  while (parentId) {
    if (seen.has(parentId) || seen.size >= 64) return;
    seen.add(parentId);
    const parent = (await core.getSession(parentId))?.value;
    if (!parent || parent.purpose) return;
    parentId = sessionParentId(parent);
  }
  const execution = (await core.getExecution(requestId))?.value;
  if (execution && execution.sessionId !== sessionId) return;
  const input = record(execution?.input) ? execution.input : undefined;
  if (input?.sendIdentityVersion === 2) {
    if (execution?.referenceHintEligible !== true || input.source !== 'user' || typeof input.content !== 'string') return;
    const first = message.content[0];
    if (!first || first.type !== 'text' || !first.text.startsWith(input.content)) return;
    return { text: input.content, ...(execution.locale ? { locale: execution.locale } : {}) };
  }
  // A dropped/truncated payload or a retained-only execution cannot establish
  // whether an input included host-added context. Never guess in those cases.
  if (execution && (!input || input.source !== 'user' || execution.kind !== 'agent')) return;
  if (!execution && await core.getExecutionReceipt(requestId)) return;
  const submission = session.desktopId ? await readReferenceSubmission(core, { desktopId: session.desktopId, sessionId }, requestId) : undefined;
  if (submission) {
    const first = message.content[0];
    if (!first || first.type !== 'text') return;
    return { text: first.text, ...(submission.locale ? { locale: submission.locale } : {}) };
  }
  return { text: textParts(message), ...(session.locale ? { locale: session.locale } : {}) };
}

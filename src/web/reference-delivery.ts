import { ui } from './ui-copy';
import type { ConversationReferenceOwner, ConversationReferenceScreenshot } from '../conversation-reference-contract';
import type { CommentContextV1 } from '../comment-contract';
import type { FrozenCommentScreenshot } from './comment-screenshot';
import { defaultWorkbenchClient, type WorkbenchClient } from './api';
import { recordReferenceDiagnostic } from './reference-diagnostics';

export const REFERENCES_CHANGED = 'worka:references-changed';
/** The caller supplies the owner frozen before selection, never the current UI destination. */
export async function addCapturedReference(input: {
  owner: ConversationReferenceOwner; referenceId: string; body: string;
  context: CommentContextV1; screenshot?: FrozenCommentScreenshot;
}, client: WorkbenchClient = defaultWorkbenchClient) {
  const { referenceId, body } = input;
  const owner = { ...input.owner };
  const { image: _image, ...context } = structuredClone(input.context);
  let screenshot: ConversationReferenceScreenshot | undefined;
  let stage: 'upload' | 'reference-add' = input.screenshot ? 'upload' : 'reference-add';
  const trace = (status: 'started' | 'completed' | 'failed') => recordReferenceDiagnostic({ stage, status, referenceId,
    sessionId: owner.sessionId, hasScreenshot: Boolean(input.screenshot), imageBytes: input.screenshot?.blob.size });
  try {
    if (input.screenshot) {
      trace('started');
      const { blob, metadata } = input.screenshot;
      const response = await client.transport.fetch(`reference-images/${metadata.imageId}`, {
        method: 'PUT', headers: { 'content-type': blob.type, 'x-workbench-token': client.transport.token?.() ?? '',
          'x-worka-image-metadata': encodeURIComponent(JSON.stringify({ ...owner, referenceId, capturedAt: metadata.capturedAt })) },
        body: blob,
      });
      const result = await response.json();
      if (!response.ok || !result.ok) throw new Error(ui("截图未能上传，引用草稿已保留，可重试"));
      screenshot = result.data;
      trace('completed');
    }
    stage = 'reference-add';
    trace('started');
    const result = await client.rpc('conversation.reference.add', { ...owner, referenceId, body, context, ...(screenshot ? { screenshot } : {}) });
    trace('completed');
    window.dispatchEvent(new window.CustomEvent(REFERENCES_CHANGED, { detail: { ...owner, connectionId: client.transport.connectionId } }));
    return result;
  } catch (error) {
    trace('failed');
    throw error;
  }
}

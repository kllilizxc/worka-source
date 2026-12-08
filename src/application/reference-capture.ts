import type { CoreStore } from '../core/store';
import type { ConversationReferenceInput, ConversationReferenceOwner } from '../conversation-reference-contract';
import { validateCaptureContext } from '../selection-context';
import { canonicalJson } from '../canonical-json';

export type ReferenceCapturePorts = {
  core: Pick<CoreStore, 'getNote' | 'getSession' | 'getExecutionMeta'>;
  /** Resolves only assets owned by this exact destination and reference ID. */
  screenshot: (owner: ConversationReferenceOwner, referenceId: string, assetId: string) => Promise<ConversationReferenceInput['screenshot']>;
};

/** Selection identity and revision are frozen evidence; neither may choose the recipient. */
export function referenceCaptureValidator(ports: ReferenceCapturePorts) {
  // Desktop snapshots also include a note's historical sessions. Their stored
  // desktop can predate the note's current placement; source visibility follows
  // that note, while ConversationReferences authorizes the recipient separately.
  async function sessionOnDesktop(id: string, desktopId: string): Promise<boolean> {
    const session = await ports.core.getSession(id);
    if (!session) return false;
    if (session.value.desktopId === desktopId) return true;
    const note = session.value.noteId ? await ports.core.getNote(session.value.noteId) : undefined;
    return note?.value.desktopId === desktopId;
  }
  return async (owner: ConversationReferenceOwner, reference: ConversationReferenceInput) => {
    const capture = validateCaptureContext(reference.context, owner.desktopId);
    for (const surface of capture.surfaces) {
      if (surface.kind === 'note' && !surface.noteId) throw new Error('便笺引用缺少对象身份');
      if (!surface.noteId) continue;
      const note = await ports.core.getNote(surface.noteId);
      if (!note || note.value.desktopId !== owner.desktopId) throw new Error('选区便笺不属于接收会话所在桌面');
      if (surface.stateRef && surface.stateRef !== note.value.stateRef) throw new Error('选区业务数据身份不匹配');
      // Do not replace a captured revision with a newer one: it identifies the evidence.
    }
    if (capture.record) {
      const addresses = [capture.record.source, ...(capture.record.owner ? [capture.record.owner] : []),
        ...(capture.record.path ?? []).flatMap(step => [step.from, step.to])];
      for (const address of addresses) {
        const note = await ports.core.getNote(address.noteId);
        if (!note || note.value.desktopId !== owner.desktopId) throw new Error('批注记录不属于当前桌面');
      }
      if (!capture.surfaces.some(surface => surface.noteId === capture.record!.source.noteId)) throw new Error('批注记录不属于选区');
    }
    for (const id of capture.relatedSessionIds) {
      if (!await sessionOnDesktop(id, owner.desktopId)) throw new Error('引用会话来源不属于当前桌面');
    }
    for (const id of capture.relatedRunIds) {
      const run = await ports.core.getExecutionMeta(id);
      if (!run) throw new Error('找不到引用运行');
      const note = run.value.noteId ? await ports.core.getNote(run.value.noteId) : undefined;
      if (note?.value.desktopId !== owner.desktopId && !(run.value.sessionId && await sessionOnDesktop(run.value.sessionId, owner.desktopId))) throw new Error('引用运行不属于当前桌面');
    }
    if (reference.screenshot) {
      const image = reference.screenshot;
      if (typeof image.assetId !== 'string' || !/^reference-image:[a-f0-9-]{36}$/i.test(image.assetId)
        || !/^[a-f0-9]{64}$/.test(image.sha256) || !['image/png', 'image/jpeg'].includes(image.mediaType)
        || ![image.width, image.height].every(value => Number.isInteger(value) && value > 0 && value <= 4096)
        || image.width * image.height > 8 * 1024 * 1024 || !Number.isFinite(image.capturedAt) || image.capturedAt < 0) throw new Error('引用截图元数据无效');
      const stored = await ports.screenshot(owner, reference.referenceId, image.assetId);
      if (!stored || canonicalJson(stored) !== canonicalJson(image)) throw new Error('引用截图不属于本次选区或已改变');
    }
  };
}

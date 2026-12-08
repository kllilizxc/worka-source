import { failureCopy, formatFailureCopy } from './model-failure-message';
/**
 * How the owner reads a run: what it was about ("Slack", "候选预览 → 执行台",
 * a conversation title) and which kind of work it was. Failure cards, the
 * recent list and notifications all name runs this way.
 */
import type { CoreStore } from './core/store';
import type { ExecutionMeta } from './core/execution-store';
import { runText } from '@dsh-workbench/runtime/internal';

/**
 * What a run was about, in the owner's words: `label` names the thing (a
 * conversation title, "A → B", a note), `what` says which kind of work it was.
 */
export async function runSubject(core: CoreStore, meta: ExecutionMeta, locale = 'zh-CN'): Promise<{ label: string; what: string }> {
  const copy = failureCopy(locale);
  const noteName = meta.noteId ? (await core.getNote(meta.noteId))?.value.name : undefined;
  if (meta.connectionId && meta.kind === 'agent') {
    const connection = (await core.readRecord<{ name?: string }>('connections', meta.connectionId))?.value;
    const inboxId = meta.id.startsWith('connection-event:') ? meta.id.slice('connection-event:'.length) : undefined;
    const inbox = inboxId ? (await core.readRecord<{ connectionId: string; requestId?: string; objectLabel?: string }>('records', `skill-inbox:${inboxId}`))?.value : undefined;
    const objectLabel = inbox?.connectionId === meta.connectionId && inbox.requestId === meta.id ? inbox.objectLabel : undefined;
    return { label: [runText(connection?.name ?? copy.connection), ...(objectLabel ? [runText(objectLabel)] : [])].join(' · '), what: copy.turn };
  }
  if (meta.kind === 'agent') {
    const session = meta.sessionId ? (await core.getSession(meta.sessionId))?.value : undefined;
    const title = session?.title;
    return { label: runText(title ?? noteName ?? copy.conversation), what: copy.turn };
  }
  if (meta.connectionId) {
    const connection = (await core.readRecord<{ key?: string; from?: { noteId?: string }; to?: { noteId?: string } }>('connections', meta.connectionId))?.value;
    const name = async (id?: string) => id ? (await core.getNote(id))?.value.name ?? copy.deletedNote : copy.note;
    const label = connection ? `${await name(connection.from?.noteId)} → ${await name(connection.to?.noteId)}` : noteName ?? copy.connection;
    return { label, what: meta.id.startsWith('internal:') ? copy.connectionCheck : copy.handoff };
  }
  if (meta.kind === 'schedule' || meta.scheduleId) {
    const name = meta.summary && !/^[[{]/.test(meta.summary) ? runText(meta.summary) : undefined;
    return { label: noteName ?? copy.schedule, what: name ? formatFailureCopy(copy.scheduledNamed, {name}) : copy.scheduledTask };
  }
  if (meta.id.startsWith('preview:')) return { label: noteName ?? copy.preview, what: copy.preview };
  if (meta.kind === 'action') {
    // The act sentence the command layer writes: "开始执行 动作 autoTick".
    const act = (await core.listRunEvents(meta.id)).find(event => event.stage === 'act')?.text;
    const name = act && /^开始执行 动作 (\S+)/.exec(act)?.[1];
    return { label: noteName ?? copy.action, what: name ? formatFailureCopy(copy.actionNamed, {name}) : copy.action };
  }
  return { label: noteName ?? copy.run, what: copy.run };
}

/** "结果不明，需要核对：原因" → "原因": the headline already says how it ended. */
export function failureReason(text: string): string {
  return runText(text.replace(/^(失败|结果不明|结果不明，需要核对|已停止|中断)[：:]\s*/, '').replace(/^(Error:\s*)+/, '')) || '没有记录原因';
}

/** "定时任务「autoTick」" + status → one sentence of what went wrong. */
export function failureHeadline(what: string, status: string): string {
  return `${what}${status === 'ambiguous' ? '不确定是否完成' : status === 'needs-input' ? '在等你' : '失败'}`;
}

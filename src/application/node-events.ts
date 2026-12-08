import type { SkillConnectionCause } from '@dsh-workbench/runtime/internal';
import type { JsonValue } from '../core/types';
import type { CoreStore } from '../core/store';
import type { SkillConnectionRecord } from '../skill-connection-model';
import type { SkillEventJournal } from '../skill-events';
import type { SkillConnectionInbox } from '../skill-connection-inbox';
export interface NodeEventCapabilities {
  readonly core: Pick<CoreStore, 'listRecords'>;
  readonly skillEvents: Pick<SkillEventJournal, 'publish'>;
  readonly skillInbox: Pick<SkillConnectionInbox, 'route'>;
  prepareSource?(noteId: string, name?: string): Promise<void>;
  deliver(connectionId: string): Promise<{ error: string } | void>;
}
/** Trusted publication routing, independent of transport or note packages. */
export class NodeEvents {
  constructor(private readonly host: NodeEventCapabilities) {}
  async publishNodeEvent(input: { noteId: string; codeVersion: string; name: string; payload: JsonValue; key?: string; cause?: SkillConnectionCause; workOrigin?: import('../external-actions').WorkOrigin; exclusive?: boolean; caller?: 'user'; attention?: import('../home-attention-log').AttentionEvent[]; /** Trusted provider verified the owner wrote this message. */ ownerAuthored?: true }) {
    await this.host.prepareSource?.(input.noteId, input.name);
    let targetConnectionId: string | undefined;
    if (input.exclusive) {
      const rows = await this.host.core.listRecords<SkillConnectionRecord>('connections', { where: value => value.schemaVersion === 2 && !value.archived });
      const matches = rows.filter(row => !input.cause?.chain.includes(row.key)
        && row.value.subscriptions.some(subscription => subscription.noteId === input.noteId && subscription.events.includes(input.name)));
      const explicit = matches.filter(row => !row.value.defaultFollowUp);
      const selected = explicit.length ? explicit : matches;
      if (!selected.length) throw new Error('当前没有订阅此请求的连线');
      if (selected.length > 1) throw new Error('多条连线可以处理此请求，请先在连线详情明确目标');
      targetConnectionId = selected[0]!.key;
    }
    const { ownerAuthored, ...eventInput } = input;
    const result = await this.host.skillEvents.publish({ ...eventInput, targetConnectionId, ...(ownerAuthored ? {origin: 'user' as const} : {}) });
    if (targetConnectionId) {
      const inbox = await this.host.skillInbox.route(result.event);
      if (inbox.length !== 1 || inbox[0]!.connectionId !== targetConnectionId) throw new Error('请求已保存，但连线在投递前变化；请检查连线详情');
      // Surface a known admission failure, including one blocking earlier inputs.
      // Paused connections still queue durably; this never waits for Agent work.
      const failure = await this.host.deliver(targetConnectionId);
      if (failure) throw new Error(failure.error);
    }
    return { id: result.event.id, duplicate: result.duplicate };
  }
}

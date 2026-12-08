import { createElement, type ComponentType } from 'react';
import type { Context } from '@deepseek-ai/cordis';
import type { ChatNodeViewProps } from '@deepseek-ai/dsh-client-ui-chat/client';
import type { SessionPendingInteraction } from '@deepseek-ai/dsh-client-ui-session/client';
import type { ConversationNodeDefinitionInput } from '@deepseek-ai/dsh-client-ui-conversation/client';
import type { DisplayAdapterHost } from '../../vendor/dsh-renderer/src/client/display-adapters';
import { useNativeCopy } from './messages';

const receiptKind = 'worka-approval-receipt';
type ApprovalReceipt = { toolName: string; reason?: string; allowed: boolean };
declare module '@deepseek-ai/dsh-client-ui-chat/client' {
  interface ChatNodeDataMap { 'worka-approval-receipt': ApprovalReceipt }
}

export const approvalReceipt: ConversationNodeDefinitionInput<null> = {
  kind: receiptKind,
  target: 'chat',
  match: {
    'approval/asked': event => event.type === 'approval/asked' ? { id: event.data.id, role: 'start' } : null,
    'approval/decided': event => event.type === 'approval/decided' ? { id: event.data.id, role: 'update' } : null,
  },
  start: () => null,
  update: () => null,
  buildViewNode({ key, id, start, matches }) {
    const operation = start?.event;
    const decision = matches.at(-1);
    if (operation?.type !== 'approval/asked' || decision?.event.type !== 'approval/decided') return null;
    const { event, location } = decision;
    const { outcome } = event.data;
    if (outcome !== 'allowed-once' && outcome !== 'rejected') return null;
    const { toolName, reason } = operation.data;
    return {
      key, id, kind: receiptKind, target: 'chat', anchorSeq: event.seq, location,
      groupTree: 'turn', visibility: 'visible',
      data: { toolName, reason, allowed: outcome === 'allowed-once' } satisfies ApprovalReceipt,
    };
  },
};

type ComposerViewProps = {
  matched?: SessionPendingInteraction & { toolName?: string };
  t: (key: string, ...args: unknown[]) => string;
};

function approvalToolLabel(tool: string, copy: ReturnType<typeof useNativeCopy>) {
  switch (tool) {
    case 'Codex command': return copy.approvalCommand;
    case 'Codex file change': return copy.approvalFileChange;
    case 'Codex permissions': return copy.approvalPermissions;
    default: return tool;
  }
}

export function approvalTitle<Props extends ComposerViewProps>(native: ComponentType<Props>) {
  return function ApprovalTitle(props: Props) {
    const copy = useNativeCopy();
    const { matched, t } = props;
    const tool = matched?.toolName;
    if (matched?.kind !== 'approval' || !tool) return createElement(native, props);
    const label = approvalToolLabel(tool, copy);
    const title = copy.approvalTitle.replace('{tool}', () => label);
    const translate: ComposerViewProps['t'] = (key, ...args) => {
      if (key === 'waiting') return title;
      if (key === 'escalation') return t(key, { toolName: label });
      return t(key, ...args);
    };
    return createElement(native, { ...props, t: translate });
  };
}

/** Keep the native approval carrier and buttons. Read outcomes from its durable audit. */
export function registerApprovalPresentation(ctx: Context) {
  const slots = ctx.slots as typeof ctx.slots & DisplayAdapterHost;
  // This child is declared by the optional DSH approval panel, so it signals
  // when the native owner view can be decorated.
  const detail = 'conversation.approval.detail' as Parameters<typeof slots.inject>[0];
  const disposeTitle = slots.inject(detail, () => slots.decorate?.<ComposerViewProps>('conversation.composer', approvalTitle) ?? (() => {}));
  const disposeEvent = ctx.uiConversation.events.register(approvalReceipt);
  const disposeView = slots.inject('conversation.chat.node', () => slots.register({ name: 'conversation.chat.node', key: receiptKind, locale: 'chat' },
    ({ node }: ChatNodeViewProps<typeof receiptKind>) => {
      const copy = useNativeCopy();
      const { allowed, toolName, reason } = node.data;
      const tool = approvalToolLabel(toolName, copy);
      const label = (allowed ? copy.approvalAllowed : copy.approvalRejected).replace('{tool}', () => tool);
      const status = <span role="status">{label}</span>;
      return reason ? <details data-worka-approval-receipt="">
        <summary>{status}</summary>
        <div data-worka-approval-reason="">{reason}</div>
      </details> : <div data-worka-approval-receipt="">{status}</div>;
    }));
  return () => { disposeView(); disposeEvent(); disposeTitle(); };
}

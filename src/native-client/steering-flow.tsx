/** Display-only adapter over the installed native flow; no private source imports. */
import { createContext, createElement, useContext, useMemo, useSyncExternalStore, type ComponentType } from 'react';
import type { DisplayAdapterHost } from '../../vendor/dsh-renderer/src/client/display-adapters';
import type { Context } from '@deepseek-ai/cordis';
import type { ISessions, SessionBinding, SessionSnapshot } from '@deepseek-ai/dsh-api-session-controller/client';
import type { GroupKey, NodeKey, RenderEntry } from '@deepseek-ai/dsh-client-ui-conversation/client';
import type { AssistantChatData, ChatConversationViewNode, ChatFlowSlotProps, ChatNode, ChatNodeViewProps, TurnTailChatData } from '@deepseek-ai/dsh-client-ui-chat/client';
import { orderSteeringRows, SteeringOrder, steeringIds } from './steering-order';
import { RunningStatusFlow } from './running-status';

type PendingInput = ChatFlowSlotProps['pendingInputs'][number];
const PENDING_KIND = 'worka-pending-steering';
declare module '@deepseek-ai/dsh-client-ui-chat/client' {
  interface ChatNodeDataMap {
    /** Client display placeholder only; never written into Session history. */
    'worka-pending-steering': { readonly input: PendingInput };
  }
}
type NativeFlow = ComponentType<ChatFlowSlotProps>;
const PendingFlow = createContext<{ native: NativeFlow; props: ChatFlowSlotProps } | null>(null);
const noSubscription = () => () => {};
const noVersion = () => 0;
const noAnchor = { anchor: () => undefined };
const pendingKey = (input: PendingInput) => `${PENDING_KIND}:${steeringIds(input)[0]}`;

/** Reuse the native pending bubble, including previews, copying and pending state. */
function PendingRow({ node }: ChatNodeViewProps<typeof PENDING_KIND>) {
  const context = useContext(PendingFlow);
  if (!context) throw new Error('Pending steering rows require their flow owner');
  const { native, props } = context;
  // This leaf asks the original renderer for one echo, never another transcript
  // or a second running status. It contains no synthetic entries, so it cannot
  // recurse back through PendingRow.
  const useSession = useMemo(() => {
    let previous: SessionSnapshot | undefined;
    let quiet: SessionSnapshot | undefined;
    return ((select?: (state: SessionSnapshot) => unknown) => props.useSession(state => {
      if (quiet === undefined || state !== previous) { previous = state; quiet = state.running ? { ...state, running: false } : state; }
      return select ? select(quiet) : quiet;
    })) as ChatFlowSlotProps['useSession'];
  }, [props.useSession]);
  return createElement(native, { ...props, entries: [], pendingInputs: [node.data.input], useSession });
}

type ToolPolicy = { subscribe?(fn: () => void): () => void; hideToolRows?(id: string): boolean };

export function buildSteeredStepTails(
  entries: readonly RenderEntry[],
  readNode: (key: NodeKey) => ChatConversationViewNode | undefined,
): { entries: RenderEntry[]; tails: Map<string, ChatNode<'turn-tail'>> } {
  const coveredSeqs = new Set<number>();
  for (const entry of entries) {
    if (entry.kind !== 'node') continue;
    const node = readNode(entry.key);
    if (node?.kind === 'turn-tail' && node.visibility !== 'hidden') {
      const seq = (node.data as TurnTailChatData | undefined)?.closing?.finalNode.seq;
      if (seq !== undefined) coveredSeqs.add(seq);
    }
  }
  const tails = new Map<string, ChatNode<'turn-tail'>>();
  const out: RenderEntry[] = [];
  for (const entry of entries) {
    out.push(entry);
    if (entry.kind !== 'node' || (entry.groupPart !== undefined && entry.groupPart !== 'response')) continue;
    const node = readNode(entry.key);
    if (!node || node.kind !== 'assistant-step' || node.visibility === 'hidden') continue;
    if (node.location.kind !== 'step' || node.location.turn.status !== 'closed') continue;
    const data = node.data as AssistantChatData | undefined;
    const finalNode = data?.finalNode;
    if (!data || !finalNode || finalNode.interrupted === true || coveredSeqs.has(finalNode.seq)) continue;
    if (!Array.isArray(data.blocks) || !data.blocks.some(block => block.kind === 'text' && block.text.trim() !== '')) continue;
    const tailKey = `worka-step-tail:${entry.key}`;
    tails.set(tailKey, {
      key: tailKey as NodeKey,
      id: tailKey,
      target: 'chat',
      kind: 'turn-tail',
      visibility: 'visible',
      anchorSeq: finalNode.seq,
      location: node.location,
      groupTree: 'turn',
      data: {
        turn: node.location.turn.turn,
        seq: finalNode.seq,
        time: finalNode.time,
        closing: { ...data, finalNode },
        branchUnavailable: true,
      },
    });
    out.push({ kind: 'node', key: tailKey as NodeKey });
  }
  return tails.size ? { entries: out, tails } : { entries: entries as RenderEntry[], tails };
}

function SteeringFlow({ native, binding, toolPolicy, ...props }: ChatFlowSlotProps & {
  native: NativeFlow; binding: SessionBinding | undefined; toolPolicy: Required<ToolPolicy>;
}) {
  const nodes = props.useChat(snapshot => snapshot.nodes);
  props.useChat(snapshot => snapshot.order);
  const groups = props.useConversation(snapshot => snapshot.views.grouped('chat'));
  const order = useMemo(() => binding ? new SteeringOrder(binding) : undefined, [binding]);
  const version = useSyncExternalStore(order?.subscribe ?? noSubscription, order?.getSnapshot ?? noVersion, noVersion);
  // Keep this map and its hook stable during ordinary streaming. Only pending
  // identities or their authoritative receipts change the synthetic seats.
  const pending = useMemo(() => new Map<string, ChatNode<typeof PENDING_KIND>>(props.pendingInputs.map(input => {
    const key = pendingKey(input);
    return [key, { key, id: key, target: 'chat', kind: PENDING_KIND, visibility: 'visible',
      anchorSeq: order?.anchor(input)?.seq ?? 0, location: { kind: 'session' }, groupTree: 'input', data: { input } }];
  })), [props.pendingInputs, order, version]);
  const plan = orderSteeringRows<RenderEntry, PendingInput>(props.entries, props.pendingInputs,
    key => nodes.get(key), key => groups?.groupSource(key as GroupKey).getSnapshot()?.members, order ?? noAnchor);
  const baseEntries: RenderEntry[] = plan.rows.map(row => row.kind === 'entry'
    ? row.entry : { kind: 'node', key: pendingKey(row.input) as NodeKey });
  const hideProcess = useSyncExternalStore(toolPolicy.subscribe, () => toolPolicy.hideToolRows(props.sessionId), () => false);
  const stepTails = useMemo(
    () => hideProcess ? buildSteeredStepTails(baseEntries, key => nodes.get(key)) : { entries: baseEntries, tails: new Map<string, ChatNode<'turn-tail'>>() },
    [hideProcess, baseEntries, nodes],
  );
  const useChatNode = useMemo(() => ((key: string, select?: (node: ChatConversationViewNode | undefined) => unknown) =>
    props.useChatNode(key, node => {
      const value = pending.get(key) ?? stepTails.tails.get(key) ?? node;
      return select ? select(value) : value;
    })) as ChatFlowSlotProps['useChatNode'], [props.useChatNode, pending, stepTails.tails]);
  const context = useMemo(() => ({ native, props }), [native, props]);
  return <PendingFlow.Provider value={context}>
    <RunningStatusFlow {...props} native={native} suppressProcess={hideProcess} entries={stepTails.entries} pendingInputs={plan.tail} useChatNode={useChatNode} />
  </PendingFlow.Provider>;
}

/** The renderer owns decoration, notification, fallback and slot authorization. */
export function registerSteeringFlow(ctx: Context): void {
  const sessions = ctx.sessions as unknown as ISessions;
  const slots = ctx.slots as typeof ctx.slots & DisplayAdapterHost;
  const serviceCtx = ctx as Context & {
    get?(name: string): ToolPolicy | undefined;
    on?(name: string, listener: (service: string) => void, options?: { global?: boolean }): () => void;
  };
  const currentPolicy = () => serviceCtx.get?.('conversationToolPresentation');
  const toolPolicy: Required<ToolPolicy> = {
    hideToolRows: id => currentPolicy()?.hideToolRows?.(id) ?? false,
    subscribe(listener) {
      let stopPolicy = currentPolicy()?.subscribe?.(listener);
      const stopService = serviceCtx.on?.('internal/service', name => {
        if (name !== 'conversationToolPresentation') return;
        stopPolicy?.();
        stopPolicy = currentPolicy()?.subscribe?.(listener);
        listener();
      }, { global: true });
      return () => { stopService?.(); stopPolicy?.(); };
    },
  };
  slots.inject('conversation.chat.node', function* () {
    yield slots.register({
      name: 'conversation.chat.node', key: PENDING_KIND, locale: 'chat',
    }, PendingRow);
    yield slots.decorate('conversation.chat.flow', (native: NativeFlow): NativeFlow =>
      (props: ChatFlowSlotProps) => <SteeringFlow {...props} native={native} binding={sessions.binding(props.sessionId)} toolPolicy={toolPolicy} />);
  });
}

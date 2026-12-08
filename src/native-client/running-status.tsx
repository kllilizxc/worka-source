/** A disclosure over the native live process; Session and transcript ownership stay native. */
import { createElement, useEffect, useState, type ComponentType } from 'react';
import type { AssistantChatData, ChatFlowSlotProps } from '@deepseek-ai/dsh-client-ui-chat/client';
import { useNativeCopy } from './messages';
import { WorkingDots } from './working-dots';
import { HOME_TYPING_DELAY_MS, isBackgroundWorkaInput, isHumanTurnInput } from './home-presentation';

const SUPPRESS_RUNNING_CSS = `[data-chat-running]:has(+ [data-worka-suppress-running]) { display: none; }`;
const WORKING_CSS = `
[data-chat-running]:has(+ [data-worka-working]) { display: none; }
[data-worka-working] { display: flex; flex-direction: column; align-items: flex-start; }
[data-worka-working-toggle] {
  display: inline-flex; align-items: center; justify-content: center;
  min-width: 44px; min-height: 44px; padding: 0 8px; border: 0;
  border-radius: var(--ui-radius-sm); background: transparent;
  color: var(--worka-agent-accent, var(--worka-accent, var(--dsw-alias-state-business-primary)));
  font: inherit; cursor: pointer; touch-action: manipulation;
}
[data-worka-working-toggle]:hover { background: color-mix(in srgb, currentColor 7%, transparent); }
[data-worka-working-toggle]:focus-visible { outline: 2px solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 2px; }
[data-worka-working-toggle][aria-disabled="true"] { cursor: default; }
[data-worka-working-row] { display: flex; align-items: center; gap: 8px; }
[data-worka-working-status], [data-worka-working-elapsed] {
  color: var(--dsw-alias-label-secondary); font-size: var(--ui-text-small); line-height: 1.5;
}
[data-worka-working-elapsed] { padding-bottom: 8px; font-variant-numeric: tabular-nums; }
[data-worka-working-announcement] {
  position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px;
  overflow: hidden; clip-path: inset(50%); white-space: nowrap;
}
[data-worka-working][data-waiting="true"] [data-worka-working-dots] > span { animation: none; opacity: .65; transform: none; }
`;

/** Hide only known process seats, leaving responses, user replies and failures available.
 * The native flow's direct-child marker scopes visibility and makes fallback automatic.
 * Native disclosures stay mounted; their local state and scroll ownership remain native. */
function processCss(turn: number): string {
  const seat = `[data-chat-turn="${turn}"]`;
  const marker = `[data-worka-working][data-turn="${turn}"]`;
  const flow = `[data-chat-flow]:has(> ${marker})`;
  const collapsed = `[data-chat-flow]:has(> ${marker}[data-process-open="false"]) > ${seat}`;
  const important = ':not(:has([data-chat-flow-kind="question-reply"], [data-chat-flow-kind="turn-error"], [data-chat-flow-kind="model-retry"], [data-chat-flow-kind="turn-max-tokens"], [data-state="error"]))';
  return `
${flow} > ${seat}[data-chat-flow-kind="turn-process"] { display: none; }
${collapsed}[data-step-process]${important}:not(:focus-within),
${collapsed}[data-chat-flow-kind="assistant-step"][data-chat-group-part="reasoning"]:not(:focus-within),
${collapsed}[data-chat-flow-kind="tool-call"]${important}:not(:focus-within) { display: none; }
`;
}

/** Keep clock ticks out of both the transcript render cycle and the live announcement. */
function Elapsed({ startTime, t }: { startTime: number; t: ChatFlowSlotProps['t'] }) {
  const copy = useNativeCopy();
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const seconds = Math.max(0, Math.floor((now - startTime) / 1000));
  const duration = [
    seconds >= 3600 ? `${Math.floor(seconds / 3600)}${t('duration.hourUnit')}` : '',
    seconds >= 60 ? `${Math.floor(seconds / 60) % 60}${t('duration.minuteUnit')}` : '',
    `${seconds % 60}${t('duration.secondUnit')}`,
  ].join('');
  return <div data-worka-working-elapsed="">{copy.processElapsed} <time dateTime={`PT${seconds}S`}>{duration}</time></div>;
}

function RunningTurn({ turn, startTime, waiting, t }: {
  turn: number | undefined; startTime: number | undefined; waiting: string | undefined; t: ChatFlowSlotProps['t'];
}) {
  const copy = useNativeCopy();
  const [expanded, setExpanded] = useState(false);
  // Waiting for the user must never be hidden behind this optional disclosure.
  const open = expanded || Boolean(waiting);
  const label = waiting ?? (open ? copy.processCollapse : copy.processExpand);
  return <div data-worka-working="" data-turn={turn} data-process-open={open} data-waiting={Boolean(waiting)}>
    <style>{WORKING_CSS}{turn === undefined ? '' : processCss(turn)}</style>
    <span data-worka-working-announcement="" role="status" aria-live="polite" aria-atomic="true">
      {waiting ?? copy.processRunning}
    </span>
    <div data-worka-working-row="">
      <button type="button" data-worka-working-toggle="" aria-label={label} title={label}
        aria-expanded={open} aria-disabled={waiting ? true : undefined}
        onClick={event => {
          if (waiting) return;
          // Some browsers do not focus clicked buttons. Move focus before
          // collapsing so a focused process control cannot keep its seat visible.
          event.currentTarget.focus();
          setExpanded(value => !value);
        }}>
        <WorkingDots />
      </button>
      {waiting && <span data-worka-working-status="">{waiting}</span>}
    </div>
    {open && startTime !== undefined && <Elapsed startTime={startTime} t={t} />}
  </div>;
}

/** Share the working animation; fast answers never flash a presence row. */
function HomeTyping() {
  const [visible, setVisible] = useState(false);
  const copy = useNativeCopy();
  useEffect(() => {
    const timer = setTimeout(() => setVisible(true), HOME_TYPING_DELAY_MS);
    return () => clearTimeout(timer);
  }, []);
  if (!visible) return null;
  // The row is the seat the closed mascot pile borrows, like a native message row and its slot.
  return <div data-worka-home-typing-row=""><div data-worka-home-typing="" role="status" aria-live="polite"
    aria-label={copy.homeTyping}
    style={{color:'var(--dsw-alias-label-secondary)',lineHeight:'1.5',minHeight:'1.5em',display:'flex',alignItems:'center'}}>
    <WorkingDots />
  </div></div>;
}

/** Decorate, never replace, the installed flow; stable children preserve native mounts. */
export function RunningStatusFlow({ native, suppressProcess = false, ...props }: ChatFlowSlotProps & {
  native: ComponentType<ChatFlowSlotProps>;
  suppressProcess?: boolean;
}) {
  const running = props.useSession(snapshot => snapshot.running);
  const turn = props.useChat(snapshot => {
    const latest = snapshot.timeline.turnOrder.at(-1);
    return latest !== undefined && snapshot.timeline.turns.get(latest)?.status === 'open' ? latest : undefined;
  });
  const startTime = props.useChat(snapshot => turn === undefined ? undefined : snapshot.timeline.turns.get(turn)?.start?.time);
  // Home's display projection has already removed preambles and private text.
  // Replace typing in the same publication that makes this turn's answer
  // readable, rather than waiting for the later turn/end or running update.
  // Background-only Worka turns stay silent until they actually emit public text.
  const showHomeTyping = props.useChat(snapshot => {
    if (!suppressProcess || turn === undefined) return false;
    const latestStep = snapshot.timeline.turns.get(turn)?.steps?.at(-1)?.step;
    let currentAnswered = false;
    let backgroundOnly = false;
    let hasHumanInput = false;
    for (const key of snapshot.locations.getTurn(turn)) {
      const node = snapshot.nodes.get(key);
      if (!node) continue;
      const source = (node.data as { source?: unknown } | undefined)?.source;
      if (node.kind === 'user' || node.kind === 'steering' || isHumanTurnInput(source)) {
        hasHumanInput = true;
        backgroundOnly = false;
        currentAnswered = false;
        continue;
      }
      if ((node.kind === 'turn-trigger' || node.kind === 'context') && isBackgroundWorkaInput(source)) {
        backgroundOnly = !hasHumanInput;
        continue;
      }
      if (node.visibility === 'hidden') continue;
      if (node.kind !== 'assistant-step') continue;
      const data = node.data as AssistantChatData;
      if (latestStep !== undefined && typeof data.step === 'number' && data.step < latestStep) continue;
      if (data.status !== 'interrupted' && data.blocks.some(block => block.kind === 'text' && block.text.trim())) {
        currentAnswered = true;
      }
    }
    return !backgroundOnly && !currentAnswered;
  });
  const copy = useNativeCopy();
  const pending = props.useSessionStatus(snapshot => snapshot.get(props.sessionId)?.pendingInteraction?.kind);
  const waiting = pending === 'approval' ? copy.processApproval : pending ? copy.processWaiting : undefined;
  return <>
    {createElement(native, props)}
    {running && (suppressProcess
      ? <>
          <span hidden data-worka-suppress-running="" />
          <style>{SUPPRESS_RUNNING_CSS}</style>
          {turn !== undefined && !waiting && showHomeTyping && <HomeTyping key={`${props.sessionId}:${turn}`} />}
        </>
      : <RunningTurn key={`${props.sessionId}:${turn ?? 'pending'}`} turn={turn} startTime={startTime} waiting={waiting} t={props.t} />)}
  </>;
}

import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { HomeHostForm } from '../home-interactions-contract';
import type { SessionInputView } from '../session-inputs';
import type { SessionTaskUnblock } from '../session-notification-policy';
import type { SessionSummary } from './api';
import { useWorkbenchClient } from './connection-context';
import { ResourceClientContext } from './runtime-contexts';
import { useContext } from 'react';
import { useResourceValue } from './use-resource-value';
import { SessionInputs } from './SessionInputs';
import { Button } from "@realiz3r/worka-ui";
import { ui } from './ui-copy';
import sessionInputStyles from './session-inputs.css' with { type: 'text' };

/** A native seat is display-only. Authority remains in the original user-only request and exact request generation. */
export function isHomeHostSeat(seat: HTMLElement | undefined, frame: HTMLIFrameElement | null | undefined, home: string): seat is HTMLElement {
  try {
    return Boolean(seat?.isConnected && seat.ownerDocument === frame?.contentDocument
      && seat.dataset.workaHomeSeatOwner === home && seat.ownerDocument.documentElement.hasAttribute('data-worka-home'));
  } catch { return false; }
}

/** Follow only this owned iframe document; old Home/desktop/backend seats cannot receive a live form. */
function useHomeHostSeats(frame: HTMLIFrameElement | null | undefined, home: string) {
  const [seats, setSeats] = useState<ReadonlyMap<string, HTMLElement>>(new Map());
  useEffect(() => {
    let doc: Document | undefined, observer: MutationObserver | undefined;
    const read = () => {
      let current: Document | undefined;
      try { current = frame?.contentDocument ?? undefined; } catch { /* Unavailable native scopes use their session link. */ }
      if (current !== doc) {
        observer?.disconnect(); doc = current;
        if (doc) { observer = new MutationObserver(read); observer.observe(doc, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-worka-home', 'data-worka-home-seat-owner'] }); }
      }
      const next = new Map<string, HTMLElement>();
      for (const seat of doc?.querySelectorAll<HTMLElement>('[data-worka-home-host-seat]') ?? [])
        if (isHomeHostSeat(seat, frame, home)) next.set(seat.dataset.workaHomeHostSeat!, seat);
      setSeats(previous => previous.size === next.size && [...next].every(([key, seat]) => previous.get(key) === seat) ? previous : next);
    };
    read(); frame?.addEventListener('load', read);
    return () => { observer?.disconnect(); frame?.removeEventListener('load', read); };
  }, [frame, home]);
  return seats;
}
const inputKey = (request: SessionInputView) => `input:${request.id}:${request.generation}`;

/** The same secure form addresses the requesting worker directly; Home receives no draft or submitted value. */
export function HomeSessionInputs({ homeSessionId, sessions, frame, publishForms, onOpenSession }: {
  homeSessionId: string; sessions: readonly SessionSummary[]; frame?: HTMLIFrameElement | null;
  publishForms?: (forms: readonly HomeHostForm[]) => void; onOpenSession?: (sessionId: string) => void;
}) {
  const seats = useHomeHostSeats(frame, homeSessionId);
  const [inputForms, setInputForms] = useState<Record<string, readonly HomeHostForm[]>>({});
  const workers = sessions.filter(session => session.homeAttentionSessionId === homeSessionId && session.homeAttentionPending);
  const workerKey = workers.map(worker => worker.id).join('|');
  const unblocks = [...new Map(workers.flatMap(worker => worker.homeUnblocks ?? []).map(fact => [`${fact.sourceNoteId}:${fact.itemId}:${fact.requestId}`, fact])).values()];
  const onInputs = useCallback((sessionId: string, forms: readonly HomeHostForm[]) => {
    setInputForms(current => JSON.stringify(current[sessionId]) === JSON.stringify(forms) ? current : { ...current, [sessionId]: forms });
  }, []);
  useEffect(() => {
    const byKey = new Map<string, HomeHostForm>();
    for (const worker of workers) for (const form of inputForms[worker.id] ?? []) if (!byKey.has(form.key)) byKey.set(form.key, form);
    for (const fact of unblocks) {
      const key = `todo:${fact.sourceNoteId}:${fact.itemId}:${fact.requestId}`;
      if (!byKey.has(key)) byKey.set(key, { key, kind: 'todo', sessionId: fact.sessionId, ...(fact.updatedAt === undefined ? {} : { createdAt: fact.updatedAt }) });
    }
    publishForms?.([...byKey.values()]);
  }, [workerKey, inputForms, publishForms, sessions]);
  useEffect(() => () => publishForms?.([]), [publishForms]);
  const inputOwners = new Map<string, string>();
  for (const worker of workers) for (const form of inputForms[worker.id] ?? []) if (!inputOwners.has(form.key)) inputOwners.set(form.key, worker.id);
  const place = (key: string, sessionId: string, body: ReactNode) => {
    const seat = seats.get(key);
    if (frame !== undefined) return isHomeHostSeat(seat, frame, homeSessionId) ? createPortal(<>{typeof sessionInputStyles === 'string' && <style>{sessionInputStyles}</style>}{body}</>, seat, key) : <div key={key} hidden inert>{body}</div>;
    return <div key={key}>{body}</div>;
  };
  return <>
    {workers.map(worker => <WorkerInputs key={worker.id} workerId={worker.id} homeSessionId={homeSessionId} onForms={onInputs} place={place} keys={new Set([...inputOwners].filter(([, owner]) => owner === worker.id).map(([key]) => key))} />)}
    {unblocks.map(fact => {
      const key = `todo:${fact.sourceNoteId}:${fact.itemId}:${fact.requestId}`;
      return place(key, fact.sessionId, <HomeTodoUnblock key={key} fact={fact} onOpenSession={onOpenSession} />);
    })}
  </>;
}

function WorkerInputs({ workerId, homeSessionId, onForms, place, keys }: { workerId: string; homeSessionId: string; keys: ReadonlySet<string>; onForms: (id: string, forms: readonly HomeHostForm[]) => void;
  place: (key: string, sessionId: string, body: ReactNode) => ReactNode }) {
  const host = useContext(ResourceClientContext);
  const { value } = useResourceValue<SessionInputView[]>(host, 'session.inputs', { sessionId: workerId });
  // A worker can retain requests from several queued inputs. Only the exact
  // request's captured source authorizes its presentation in this Home.
  const eligible = (value ?? []).filter(request => request.homeAttentionSessionId === homeSessionId);
  const identity = JSON.stringify(eligible.map(request => ({ key: inputKey(request), kind: 'input', sessionId: request.sessionId, ...(request.createdAt === undefined ? {} : { createdAt: request.createdAt }) })));
  useEffect(() => { onForms(workerId, JSON.parse(identity)); }, [workerId, identity, onForms]);
  useEffect(() => () => onForms(workerId, []), [workerId, onForms]);
  return eligible.filter(request => keys.has(inputKey(request))).map(request => place(inputKey(request), request.sessionId,
    <SessionInputs key={inputKey(request)} sessionId={request.sessionId} requestId={request.id} />));
}

function HomeTodoUnblock({ fact, onOpenSession }: { fact: SessionTaskUnblock; onOpenSession?: (sessionId: string) => void }) {
  const client = useWorkbenchClient();
  const [pending, setPending] = useState(false), [error, setError] = useState(''), [sent, setSent] = useState(false);
  return <section className="session-inputs">
    <strong>{fact.title}</strong>
    <section className="folio-detail-section" aria-label={ui('解除阻塞')}>
      <p>{fact.request}</p>
      <Button variant="secondary" disabled={pending || sent} onClick={async () => {
        if (pending || sent) return;
        setPending(true); setError('');
        try {
          const result = await client.rpc('session.requestFromNote', { sourceNoteId: fact.sourceNoteId, query: 'unblockRequest', queryInput: { itemId: fact.itemId }, requestId: fact.requestId });
          setSent(true);
          onOpenSession?.(result.sessionId);
        } catch (cause) {
          setError(cause instanceof Error ? cause.message : String(cause));
        } finally {
          setPending(false);
        }
      }}>{pending ? ui('正在发送…') : sent ? ui('已发送') : fact.label}</Button>
      {sent && <p role="status">{ui('已发送，可在目标对话中查看进展。')}</p>}
      {error && <p role="alert">{error}</p>}
    </section>
  </section>;
}

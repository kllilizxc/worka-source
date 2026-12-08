import { Button, Label, Textarea } from "@realiz3r/worka-ui";
import { useContext, useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { ExternalAnchor } from './ExternalAnchor';
import { ConnectionExitContext, useWorkbenchClient } from './connection-context';
import { getWorkingSetStore } from './working-set';
import { composerDraftWriter, readSavedComposer, readSavedConversation, saveComposerDraft } from './conversation-recovery';
import { registerNativeHandoffParticipant } from './native-handoff';
import { retryStartup } from './startup-state';
import type { SavedComposerDraft, SavedConversation } from '../conversation-recovery-contract';
import { ui } from './ui-copy';
import { useHostLocale } from './locales';
import './saved-conversation.css';

/** The saved reader uses the host's existing Markdown presentation. Native
 * messages, controls and sends continue to belong to the live DSH document. */
export function SavedConversationPanel({ desktopId, sessionId, title, reconnecting, onPrepared, onRetry, onClose }: {
  desktopId: string; sessionId?: string; title: string; reconnecting: boolean; onPrepared?(): void; onRetry?(): void; onClose(): void;
}) {
  useHostLocale();
  const client = useWorkbenchClient();
  const [conversation, setConversation] = useState<SavedConversation>();
  const [draft, setDraft] = useState<SavedComposerDraft>({ version: 1, text: '', attachmentCount: 0 });
  const [ready, setReady] = useState(false), [failure, setFailure] = useState(false), [saving, setSaving] = useState(false);
  const [frozen, setFrozen] = useState(false), freezeRef = useRef(false);
  const [loadRevision, setLoadRevision] = useState(0);
  const generation = useRef(0), revision = useRef(0);
  const connectionExit = useContext(ConnectionExitContext);
  const ownerRef = useRef<{ ready: Promise<void>; push(value: SavedComposerDraft): Promise<void>; flush(): Promise<void> } | undefined>(undefined);
  const callbacks = useRef({ onPrepared, onClose }); callbacks.current = { onPrepared, onClose };
  useEffect(() => {
    const serial = ++generation.current;
    const identity = client.getContentIdentity();
    if (!loadRevision) setConversation(undefined);
    setDraft({ version: 1, text: '', attachmentCount: 0 }); setReady(false); setFailure(false);
    if (!identity || !sessionId) { callbacks.current.onPrepared?.(); return; }
    const writer = composerDraftWriter();
    let active = true, accepting = true, next: SavedComposerDraft | undefined, work: Promise<void> | undefined, error: unknown;
    const revoke = () => { active = false; accepting = false; };
    const write = (value: SavedComposerDraft) => saveComposerDraft(identity, desktopId, sessionId, {
      ...value, attachments: value.attachments?.map(({ id, kind }) => ({ id, kind })),
    }, getWorkingSetStore(), () => active, writer);
    const owner = {
      ready: Promise.resolve(),
      push(value: SavedComposerDraft) {
        if (!accepting || !active) return Promise.reject(new Error('Conversation retired'));
        next = value; error = undefined;
        if (!work) work = Promise.resolve().then(async () => {
          while (next) { const latest = next; next = undefined; await write(latest); }
        }).catch(cause => { error = cause; throw cause; }).finally(() => { work = undefined; });
        return work;
      },
      async flush() { await owner.ready; if (work) await work; if (error) throw error; },
    };
    ownerRef.current = owner;
    const freeze = () => { freezeRef.current = true; setFrozen(true); };
    const resume = () => { freezeRef.current = false; setFrozen(false); };
    const unregister = registerNativeHandoffParticipant({ key: `conversation:${desktopId}:${sessionId}`, freeze, resume, flush: owner.flush,
      ready: async () => { throw new Error('Online conversation is not ready'); },
      refresh: async () => { throw new Error('Online conversation is not ready'); } });
    const leave = connectionExit?.register({ checkpoint: async () => { freeze(); await owner.flush(); }, resume });
    window.addEventListener('worka-owner-revoked', revoke);
    void readSavedConversation(identity, desktopId, sessionId).then(messages => { if (serial === generation.current) setConversation(messages?.value); });
    owner.ready = readSavedComposer(identity, desktopId, sessionId, getWorkingSetStore(), writer).then(input => {
      if (serial !== generation.current) return;
      setDraft(input?.value ?? { version: 1, text: '', attachmentCount: 0 }); setReady(true);
    }).catch(cause => { if (serial === generation.current) setFailure(true); throw cause; });
    void owner.ready.catch(() => {});
    return () => {
      generation.current++; accepting = false; unregister(); leave?.();
      // Accepted writes retain their exact old identity through an ordinary
      // close. Revocation cancels immediately; CAS fences any newer document.
      void owner.flush().catch(() => {}).finally(() => { active = false; window.removeEventListener('worka-owner-revoked', revoke); });
      if (ownerRef.current === owner) ownerRef.current = undefined;
    };
  }, [client, desktopId, sessionId, connectionExit, loadRevision]);
  useEffect(() => {
    if (!reconnecting) { freezeRef.current = false; setFrozen(false); return; }
    let current = true;
    freezeRef.current = true; setFrozen(true);
    void (ownerRef.current?.flush() ?? Promise.resolve()).then(() => { if (current) callbacks.current.onPrepared?.(); }, () => {
      if (current) { setFailure(true); freezeRef.current = false; setFrozen(false); }
    });
    return () => { current = false; };
  }, [reconnecting, desktopId, sessionId, loadRevision]);
  const edit = (text: string) => {
    const identity = client.getContentIdentity();
    if (!ready || !identity || !sessionId || freezeRef.current) return;
    const next = { ...draft, text }, serial = generation.current, write = ++revision.current;
    setDraft(next); setSaving(true);
    void ownerRef.current!.push(next).then(() => {
      if (serial !== generation.current || write !== revision.current) return;
      setSaving(false); setFailure(false);
      if (reconnecting) { freezeRef.current = true; setFrozen(true); callbacks.current.onPrepared?.(); }
    }, () => { if (serial === generation.current && write === revision.current) { setSaving(false); setFailure(true); } });
  };
  const close = () => { void (ownerRef.current?.flush() ?? Promise.resolve()).then(() => callbacks.current.onClose(), () => setFailure(true)); };
  const retry = () => {
    if (!ready) { setLoadRevision(value => value + 1); onRetry?.(); void retryStartup(); return; }
    setSaving(true);
    void ownerRef.current!.push(draft).then(() => {
      setSaving(false); setFailure(false); onRetry?.(); void retryStartup();
    }, () => { setSaving(false); setFailure(true); });
  };
  return <section className="native-conversation-popover saved-conversation" data-layout="embedded" data-presentation="expanded" data-offline-conversation role="region" aria-label={title}>
    <header className="native-conversation-header"><strong>{title}</strong><Button size="sm" variant="ghost" aria-label={ui('关闭')} onClick={close}><X size={14} /></Button></header>
    <p className="saved-conversation-status" role="status">{ui.known(reconnecting ? '正在恢复连接，已保存的对话仍可查看。' : '正在显示此设备保存的对话，联网后继续更新。')}</p>
    <div className="saved-conversation-messages overflow-auto">
      {conversation?.hasMore && <p className="saved-conversation-status">{ui.known('仅显示最近保存的消息，更早内容联网后可查看。')}</p>}
      {conversation?.messages.map(message => <article className="saved-conversation-message" data-role={message.role} key={message.id}>
        <strong className="saved-conversation-author">{message.role === 'user' ? ui.known('你') : 'Worka'}</strong>
        <div className="inbox-markdown"><ReactMarkdown remarkPlugins={[remarkGfm]} components={{ a: ExternalAnchor, img: ({ alt }) => <span>{alt || ui.known('图片尚未保存在此设备上')}</span> }}>{message.text}</ReactMarkdown></div>
        {message.attachments?.map((attachment, index) => attachment.image ? <img className="saved-conversation-image" src={attachment.image} alt={attachment.name} key={index} />
          : <p className="saved-conversation-status" key={index}>{attachment.name} · {ui.known('附件联网后可查看')}</p>)}
        {message.partial && <p className="saved-conversation-status">{ui.known('回复尚未结束，联网后继续更新。')}</p>}
      </article>)}
      {!conversation && <p className="saved-conversation-status">{ui('此对话尚未保存在设备上，连接后可继续')}</p>}
    </div>
    {ready && <div className="saved-conversation-composer">
      <Label className="grid gap-2"><span>{ui.known('未发送的草稿')}</span><Textarea rows={2} value={draft.text} onChange={(event) => edit(event.currentTarget.value)} readOnly={frozen} /></Label>
      {draft.attachments?.map(item => <p className="saved-conversation-status" key={item.id}>{item.file.name} · {ui.known('附件已保存在此设备上')}</p>)}
      <p className="saved-conversation-status" role="status">{ui.known(failure ? '此设备暂时无法保存草稿，请保留当前页面。' : saving ? '正在保存草稿…' : '草稿保存在此设备上，不会自动发送。')}</p>
    </div>}
    {failure && !ready && <p className="saved-conversation-status" role="alert">{ui.known('此设备的草稿暂时无法恢复，请保留当前页面。')}</p>}
    <div className="saved-conversation-actions"><Button size="sm" variant="secondary" onClick={retry}>{ui('重新连接')}</Button></div>
  </section>;
}

import { Button, DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger, Label, RadioGroup, RadioGroupItem, ScrollArea } from "@realiz3r/worka-ui";
import { useHostLocale } from './locales';
import { ui, uiLocale } from './ui-copy';
import {useEffect,useId,useRef,useState} from 'react';
import {createPortal} from 'react-dom';
import {ChevronDown,Copy,LoaderCircle,RefreshCw,Share2,X} from 'lucide-react';
import {type RpcOutput} from './api';
import {useWorkbenchRpc} from './connection-context';
import {escapeLayer,useEscapeBack} from './use-escape-back';
import {cleanSessionTitle} from './view-model';
import './remote-access.css';
type Details=RpcOutput<'remoteAccess.share.inspect'>;
type Share = Details['shares'][number];
type Connection=RpcOutput<'remoteAccess.connection.status'>;

function recipientNames(sessions: Details['sessions']) {
  const names = new Map(sessions.map(({id, title}) => [id, cleanSessionTitle(title) || ui('新对话')]));
  const counts = new Map<string, number>();
  for (const name of names.values()) counts.set(name, (counts.get(name) ?? 0) + 1);
  for (const [id, name] of names) {
    if (counts.get(name)! > 1) names.set(id, `${name} · ${id}`);
  }
  return names;
}

function recipientOption(id: string, name: string, disabled = false) {
  return <Label key={id} className="min-h-(--ui-touch) px-2">
    <RadioGroupItem value={id} disabled={disabled} /><span className="wrap-anywhere">{name}</span>
  </Label>;
}

function ShareChoice({label, name = label, value, options, onChange, container, disabled}: {
  label: string;
  name?: string;
  value: string;
  options: {value: string; text: string}[];
  onChange: (value: string) => void;
  container: HTMLDialogElement | null;
  disabled: boolean;
}) {
  const id = useId();
  const selected = options.find(option => option.value === value);
  return <>
    <Label htmlFor={id}>{label}</Label>
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild disabled={disabled}>
        <Button id={id} variant="outline" aria-label={name} aria-describedby={id + '-value'} className="max-w-full">
          <span id={id + '-value'} className="truncate">{selected?.text ?? ui('暂不可用')}</span><ChevronDown size={14} />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent aria-labelledby={id} container={container ?? undefined} align="start" collisionBoundary={container} collisionPadding={8}
        style={{maxWidth: 'var(--radix-dropdown-menu-content-available-width)'}}>
        <DropdownMenuRadioGroup value={value} onValueChange={onChange}>
          {options.map(option => <DropdownMenuRadioItem key={option.value} value={option.value} textValue={option.text}>
            {option.text}
          </DropdownMenuRadioItem>)}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  </>;
}

export function NoteShareControl({noteId,open:controlledOpen,onOpenChange}:{noteId:string;open?:boolean;onOpenChange?:(open:boolean)=>void}){
 const rpc=useWorkbenchRpc();
  useHostLocale();
 const dialog=useRef<HTMLDialogElement>(null),active=useRef(false),lock=useRef(false);
 const [internalOpen,setInternalOpen]=useState(false),[data,setData]=useState<Details>(),[connection,setConnection]=useState<Connection>();
 const open=controlledOpen??internalOpen;
 function setOpen(next:boolean){setInternalOpen(next);onOpenChange?.(next)}
 const [recipient,setRecipient]=useState(''),[editing,setEditing]=useState(false),[previews,setPreviews]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState('');
 const [link, setLink] = useState<{id: string; revision: number; url: string}>();
 async function refresh() {
   const [details, status] = await Promise.all([rpc('remoteAccess.share.inspect', {noteId}), rpc('remoteAccess.connection.status', {})]);
   if (!active.current) return;
   setData(details);
   setEditing(value => value && details.writable);
   setPreviews(value => value && details.previews);
   setConnection(status);
 }
 function close(){active.current=false;setOpen(false);setLink(undefined)}
 useEscapeBack(open,escapeLayer.confirmation,close,dialog);
 useEffect(()=>{active.current=open;if(!open){dialog.current?.close();return}dialog.current?.showModal();void refresh().catch(e=>setError(String(e)));return()=>{active.current=false}},[open,noteId]);
 async function run(action:()=>Promise<void>){if(lock.current)return;lock.current=true;setBusy(true);setError('');setNotice('');try{await action();await refresh()}catch(e){if(active.current)setError(e instanceof Error?e.message:ui("操作未完成"))}finally{lock.current=false;setBusy(false)}}
 async function origin(){const status=await rpc('remoteAccess.connection.status',{});const next=status.phase==='connected'?status:await rpc('remoteAccess.connection.connect',{});if(next.phase!=='connected')throw Error(ui("连接服务尚未建立"));return next.origin}
 function showLink(base: string, result: RpcOutput<'remoteAccess.share.create'>) {
   if (!active.current) return;
   const url = new URL('/share/' + encodeURIComponent(noteId), base);
   url.hash = result.token;
   const {share} = result;
   setData(details => details && {...details, shares: [share, ...details.shares.filter(item => item.id !== share.id)]});
   setLink({id: share.id, revision: share.revision, url: url.href});
 }
 const recipients = recipientNames(data?.sessions ?? []);
 const input={noteId,allowEdits:editing,allowPreviews:previews,...(recipient?{contextSessionId:recipient}:{})};
 const available=Boolean(data?.eligible&&connection&&connection.phase!=='not-configured');
 const choiceProps = {container: dialog.current, disabled: busy};
 const currentShare = data?.shares.find(share => share.enabled && share.id === link?.id && share.revision === link.revision);
 const otherShares = (data?.shares ?? []).filter(share => share !== currentShare)
   .sort((a, b) => b.createdAt - a.createdAt);
 const stoppedShares = otherShares.filter(share => !share.enabled);

 function shareRow(share: Share) {
   const current = share === currentShare;
   return <div className="note-share-row" key={share.id}>
     <div>
       <strong>{current ? ui('共享中（当前链接）') : share.enabled ? ui('共享中') : ui('已停止')}
         <small>{new Date(share.createdAt).toLocaleString(uiLocale())}</small>
       </strong>
       <p>{share.scope.actions.includes('state.patch') ? ui('可编辑') : ui('只读')} · {share.scope.previews ? ui('可打开关联预览') : ui('不共享预览')} · {share.scope.contextSessionId ? ui('批注加入：{p0}', { p0: recipients.get(share.scope.contextSessionId) ?? ui('接收会话已不可用') }) : ui('不接收批注')}</p>
       {current && <p>{ui('持有链接的人可按这些权限访问。')}</p>}
     </div>
     <div className="note-share-actions">
       {current && link && available && <Button key={share.revision} autoFocus size="sm" onClick={() => void run(async () => {
         await navigator.clipboard.writeText(link.url);
         setNotice(ui('共享链接已复制。'));
       })}><Copy size={14}/>{ui('复制共享链接')}</Button>}
       {share.enabled && <Button size="sm" variant="ghost" disabled={busy} onClick={() => void run(async () => {
         await rpc('remoteAccess.share.disable', {shareId: share.id});
         if (current) setLink(undefined);
         setNotice(ui('已停止此共享，原链接立即失效。'));
       })}>{ui('停止共享')}</Button>}
       {available && <Button size="sm" variant="ghost" disabled={busy} onClick={() => void run(async () => {
         const base = await origin();
         const result = await rpc('remoteAccess.share.rotate', {shareId: share.id, replacement: {...input, expectedRevision: share.revision}});
         showLink(base, result);
         setNotice(ui('已按当前权限生成新链接，旧链接失效。'));
       })}>{share.enabled ? ui('按当前权限更换链接') : ui('按当前权限重新共享')}</Button>}
     </div>
   </div>;
 }
 return <>{controlledOpen===undefined&&<Button variant="ghost" size="sm" aria-label={ui("共享此便笺")} onClick={()=>{setError('');setNotice('');setOpen(true)}}><Share2 size={16}/></Button>}
 {createPortal(<dialog className="note-share-dialog" ref={dialog} aria-labelledby={`note-share-${noteId}`} onCancel={close} onClose={close}>
  <header className="panel-header">
   <div className="panel-title"><div className="panel-title-icon ui-tile"><Share2 size={16}/></div><div className="panel-title-copy"><h2 id={`note-share-${noteId}`}>{ui.rich("共享便笺")}</h2><p>{data?.name??ui("正在读取便笺")}</p></div></div>
   <div className="panel-header-actions"><button type="button" className="icon-button" aria-label={ui("刷新共享状态")} title={ui("刷新共享状态")} disabled={busy} onClick={()=>{void run(async()=>{})}}>{busy?<LoaderCircle size={16} className="animate-spin" />:<RefreshCw size={15}/>}</button><button type="button" className="icon-button" aria-label={ui("关闭共享设置")} onClick={close}><X size={16}/></button></div>
  </header>
  <ScrollArea className="note-share-scroll" type="auto"><div className="note-share-body">
   {!data?<p role="status">{ui.rich("正在读取共享设置…")}</p>:!available?<div className="panel-empty note-share-unavailable"><div className="ui-tile"><Share2 size={20}/></div><strong>{ui("暂时不能共享")}</strong><p>{!data.eligible?ui.known(data.reason):ui("还没有配置连接服务，链接无法从外部打开。")}</p></div>:<>
    <section className="note-share-field">
     {data.writable ? <>
       <ShareChoice {...choiceProps} label={ui('访客权限')} value={editing ? 'edit' : 'read'} onChange={value => setEditing(value === 'edit')}
         options={[{value: 'read', text: ui('只读')}, {value: 'edit', text: ui('允许编辑共享状态')}]} />
       <p>{ui('访客看到实时内容；编辑还需便笺允许。')}</p>
     </> : <>
       <h3>{ui('访客权限')}</h3>
       <p>{ui('当前便笺版本未开放访客编辑，共享链接为只读。')}</p>
     </>}
    </section>
    {data.previews && <section className="note-share-field">
     <ShareChoice {...choiceProps} label={ui('关联预览')} name={ui('关联预览权限')} value={previews ? 'allow' : 'deny'} onChange={value => setPreviews(value === 'allow')}
       options={[{value: 'deny', text: ui('不共享关联预览')}, {value: 'allow', text: ui('允许打开运行中的关联预览')}]} />
     <p>{ui('停止共享时，预览访问也会关闭。')}</p>
    </section>}
    <section className="note-share-field">
     <h3>{ui('访客批注')}</h3>
     <ScrollArea className="note-share-recipients" type="auto">
       <RadioGroup aria-label={ui('批注接收会话')} orientation="vertical" className="gap-0"
         value={recipient} onValueChange={setRecipient} disabled={busy}>
         {recipientOption('', ui('不接收访客批注'))}
         {recipient && !recipients.has(recipient) && recipientOption(recipient, ui('接收会话已不可用'), true)}
         {Array.from(recipients, ([id, name]) => recipientOption(id, name))}
       </RadioGroup>
     </ScrollArea>
    <p className="note-share-help-row"><span>{ui.rich("批注只放进所选对话，由你决定是否发送。")}</span>{data.desktopId&&<Button size="sm" variant="ghost" disabled={busy} onClick={()=>{void run(async()=>{const session=await rpc('session.prepare',{desktopId:data.desktopId,newSession:true});setRecipient(session.sessionId);setNotice(ui("已创建接收会话，没有发送消息。"))})}}>{ui.rich("新建接收会话")}</Button>}</p></section>
    {!currentShare && <Button className="note-share-create" variant="default" disabled={busy||!connection||connection.phase==='closed'} onClick={()=>{void run(async()=>{const base=await origin();showLink(base,await rpc('remoteAccess.share.create',input))})}}>{ui.rich("创建共享链接")}</Button>}
   </>}
   {(currentShare || otherShares.length > 0) && <section className="note-share-existing">
     <h3>{ui('已有共享')}</h3>
     {currentShare && shareRow(currentShare)}
     {otherShares.filter(share => share.enabled).map(shareRow)}
     {stoppedShares.length > 0 && <details>
       <summary className="min-h-(--ui-touch) cursor-pointer content-center text-muted-foreground">
         {ui('已停止的共享（{p0}）', {p0: stoppedShares.length})}
       </summary>
       {stoppedShares.map(shareRow)}
     </details>}
   </section>}
  </div></ScrollArea>
  {(error||notice)&&<footer className="ui-separated-top">{error&&<p role="alert">{error}</p>}{notice&&<p role="status">{notice}</p>}</footer>}
 </dialog>,document.body)}</>;
}

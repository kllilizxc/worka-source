import { LoaderCircle, ArrowLeft, Check, ChevronDown, ChevronRight, FileText, RefreshCw, Send, Sparkles, Upload } from "lucide-react";
import { Button, Checkbox, Input, Label, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, Textarea } from "@realiz3r/worka-ui";
import { useCallback, useContext, useEffect, useRef, useState } from 'react';
import type { ContributionInspection, ContributionSelection, PublicationDestination, PublicationJob, PublicationPreview, PublicationTarget } from '../market/types';
import { useWorkbenchRpc } from './connection-context';
import { ResourceClientContext } from './runtime-contexts';
import { useResourceValue } from './use-resource-value';
import { DesktopImportAuthorization } from './DesktopImportAuthorization';
import { ExternalAnchor } from './ExternalAnchor';
import { NoteIcon } from '../../sdk/react/src/note-icon';
import { PanelEmpty, StatusBadge } from './PanelChrome';
import type { StatusTone } from './view-model';
import { publicationErrorMessage } from './api-error';
import { ProviderConnectionNotice } from './ProviderConnectionNotice';
import { FeedbackNotice } from './FeedbackNotice';
import { escapeLayer, useEscapeBack } from './use-escape-back';
import { errorMessage } from './view-model';
import { ui } from './ui-copy';

type Member = Awaited<ReturnType<import('../desktop-template').DesktopTemplates['publicationMembers']>>[number];
type MemberMode = 'latest'|'fixed'|'embed';

function friendlyPublishError(cause: unknown): string {
  if ((cause as { code?: string } | null)?.code === 'github-publishing-unavailable') {
    return ui('当前版本暂未开启发布功能，请使用正式版客户端操作。');
  }
  return errorMessage(cause);
}

function friendlyJobError(text: string): string {
  if (text.includes('github-publishing-unavailable') || text === '此 GitHub 站点尚未配置发布授权，请使用包含 GitHub 授权配置的发行版') {
    return ui('当前版本暂未开启发布功能，请使用正式版客户端操作。');
  }
  return publicationErrorMessage(text);
}

function friendlyStage(stage: string): string {
  switch (stage) {
    case '准备源码仓库':
    case '上传已确认的源码快照':
    case '等待发布':
      return ui('正在准备内容…');
    case '读取上游仓库':
      return ui('正在检查修改…');
    case '正在创建贡献分支与 PR':
      return ui('正在发送给原作者…');
    case '已发起上游 PR':
      return ui('已发送给原作者，等待确认');
    case '已发布到 GitHub':
      return ui('发布完成，已生成分享链接');
    case '待确认发布内容':
    case '待确认贡献内容':
      return ui('核对无误后即可完成发布');
    default:
      return ui.known(stage);
  }
}

/** `initial` (`kind:objectId`) preselects the object the person chose to publish from its active view or 已获取. */
export function MarketPublishPanel({desktopId,initial,onBack}:{desktopId?:string;initial?:string;onBack:()=>void}) {
  const rpc = useWorkbenchRpc(), host = useContext(ResourceClientContext);
  const jobs = useResourceValue<PublicationJob[]>(host,'market.publishStatus',{});
  const [targets,setTargets] = useState<PublicationTarget[]>([]);
  const [target,setTarget] = useState<string>();
  const [destination,setDestination] = useState<PublicationDestination>('release');
  const [name,setName] = useState(''), [description,setDescription] = useState(''), [repository,setRepository] = useState('');
  const [contribTitle,setContribTitle] = useState(''), [contribNote,setContribNote] = useState('');
  const [includeLayout,setIncludeLayout] = useState(false);
  const [showMoreOptions,setShowMoreOptions] = useState(false);
  const [pickingChanges,setPickingChanges] = useState(false);
  const [members,setMembers] = useState<Member[]>();
  const [memberModes,setMemberModes] = useState<Record<string,MemberMode>>({});
  const [listing,setListing] = useState<import('../market/submissions').ListingResult>();
  const [visibility,setVisibility] = useState<'default'|'private'|'public'>('default');
  const [bump,setBump] = useState<'patch'|'minor'|'major'>('patch');
  const [preview,setPreview] = useState<PublicationPreview>();
  const [file,setFile] = useState<{path:string;content:string|null}>();
  const [inspection,setInspection] = useState<ContributionInspection>();
  const [inspecting,setInspecting] = useState(false);
  /** Selected hunk indices per changed file path when contributing upstream. */
  const [selectedHunks,setSelectedHunks] = useState<Record<string, number[]>>({});
  const [error,setError] = useState<string>(), [busy,setBusy] = useState(false), [loading,setLoading] = useState(true);
  const lock = useRef(false), alive = useRef(true);
  const inspectAbort = useRef<AbortController | null>(null);
  const manualDestination = useRef(false);

  const loadContribution = useCallback((row: PublicationTarget, layout: boolean, modes: Record<string, MemberMode>, autoSelectMaintainer = false) => {
    inspectAbort.current?.abort();
    const controller = inspectAbort.current = new AbortController();
    setInspecting(true);
    setError(undefined);
    void rpc('market.contributeInspect', {
      kind: row.kind,
      objectId: row.objectId,
      ...(row.kind === 'desktop' ? { includeCanvasLayout: layout, memberModes: modes } : {}),
    }, { signal: controller.signal }).then(result => {
      if (controller.signal.aborted || !alive.current) return;
      setInspection(result);
      const initialSelections: Record<string, number[]> = {};
      for (const item of result.files) {
        initialSelections[item.path] = item.hunks.map(h => h.index);
      }
      setSelectedHunks(initialSelections);
      if (autoSelectMaintainer && result.canPushUpstream && !manualDestination.current) {
        setDestination('release');
      }
    }).catch(cause => {
      if (!controller.signal.aborted && alive.current) setError(friendlyPublishError(cause));
    }).finally(() => {
      if (!controller.signal.aborted && alive.current) setInspecting(false);
    });
  }, [rpc]);

  const selectTarget = useCallback((row?: PublicationTarget) => {
    inspectAbort.current?.abort();
    manualDestination.current = false;
    setTarget(row ? row.kind+':'+row.objectId : undefined);
    const hasForeignUpstream = Boolean(row?.upstream && !row.upstream.own);
    setDestination(hasForeignUpstream ? 'contribute' : 'release');
    setName(row?.name ?? '');
    setDescription(row?.description ?? '');
    setContribTitle(row ? ui('{p0} 优化', { p0: row.name }) : '');
    setContribNote('');
    setMembers(undefined);
    setMemberModes({});
    setListing(undefined);
    setRepository('');
    setBump('patch');
    setVisibility('default');
    setIncludeLayout(false);
    setShowMoreOptions(false);
    setPickingChanges(false);
    setInspection(undefined);
    setInspecting(false);
    setSelectedHunks({});
    setError(undefined);
    if (hasForeignUpstream && row) {
      loadContribution(row, false, {}, true);
    }
  }, [loadContribution]);

  useEffect(() => {
    alive.current = true; const controller = new AbortController();
    void rpc('market.publishTargets',desktopId ? {desktopId} : {},{signal:controller.signal}).then(rows => {
      if (controller.signal.aborted) return;
      setTargets(rows);
      selectTarget(rows.find(row => row.kind+':'+row.objectId === initial) ?? rows[0]);
    }).catch(cause => {if (!controller.signal.aborted) setError(friendlyPublishError(cause));}).finally(() => {if (!controller.signal.aborted) setLoading(false);});
    return () => {alive.current=false;controller.abort();inspectAbort.current?.abort();};
  },[rpc,desktopId,selectTarget,initial]);

  const act = async (operation:()=>Promise<void>) => {
    if (lock.current) return; lock.current=true;setBusy(true);setError(undefined);
    try {await operation();} catch(cause) {if(alive.current)setError(friendlyPublishError(cause));}
    finally {lock.current=false;if(alive.current)setBusy(false);}
  };
  const back = () => {if(file)setFile(undefined);else if(preview)setPreview(undefined);else onBack();};
  useEscapeBack(true,escapeLayer.panel+0.2,back);
  const selected = targets.find(row=>row.kind+':'+row.objectId===target);
  const hasForeignUpstream = Boolean(selected?.upstream && !selected.upstream.own);
  const desktop = selected?.kind==='desktop' ? selected.objectId : undefined;

  useEffect(() => {
    if (!desktop) return;
    const controller = new AbortController();
    void rpc('market.publishMembers',{desktopId:desktop},{signal:controller.signal})
      .then(rows=>{if (!controller.signal.aborted) setMembers(rows);})
      .catch(cause=>{if (!controller.signal.aborted) setError(friendlyPublishError(cause));});
    return () => controller.abort();
  },[desktop,rpc]);

  const switchDestination = (next: PublicationDestination) => {
    manualDestination.current = true;
    setDestination(next);
    setError(undefined);
    if (next !== 'contribute') {
      inspectAbort.current?.abort();
      setInspecting(false);
    } else if (selected && !inspection && !inspecting) {
      loadContribution(selected, includeLayout, memberModes);
    }
  };

  const toggleFileSelection = (filePath: string, allHunks: number[], checked: boolean) => {
    setSelectedHunks(current => {
      const next = { ...current };
      if (checked) next[filePath] = [...allHunks];
      else delete next[filePath];
      return next;
    });
  };

  const toggleHunkSelection = (filePath: string, hunkIndex: number, checked: boolean) => {
    setSelectedHunks(current => {
      const existing = new Set(current[filePath] ?? []);
      if (checked) existing.add(hunkIndex);
      else existing.delete(hunkIndex);
      const next = { ...current };
      if (existing.size) next[filePath] = [...existing].sort((a, b) => a - b);
      else delete next[filePath];
      return next;
    });
  };

  const contributionSelections: ContributionSelection[] = inspection
    ? inspection.files.flatMap(change => {
        const chosen = selectedHunks[change.path];
        if (!chosen?.length) return [];
        const allIndices = change.hunks.map(h => h.index);
        const allChosen = chosen.length === allIndices.length && allIndices.every(i => chosen.includes(i));
        return [allChosen ? { path: change.path } : { path: change.path, hunks: chosen }];
      })
    : [];
  const allChangesSelected = !!inspection && inspection.files.length > 0 && contributionSelections.length === inspection.files.length
    && contributionSelections.every(item => item.hunks === undefined);

  const membersReady = !desktop || !!members && members.every(row=>row.state!=='edited' || memberModes[row.noteId]==='embed');
  const canList = selected && destination !== 'contribute' && (selected.publishedRepository || (!hasForeignUpstream && selected.repository) || jobs.value?.some(job=>job.kind===selected.kind && job.objectId===selected.objectId && job.destination !== 'contribute' && job.status==='published'));
  const submitListing = () => act(async()=>{
    if (!selected) return;
    const result=await rpc('market.submitListing',{kind:selected.kind,objectId:selected.objectId,name,description});
    if(alive.current)setListing(result);
  });
  const directUpstreamRepo = hasForeignUpstream && destination === 'release' && !repository.trim() ? selected?.upstream : undefined;
  const publishInput = selected && membersReady && {kind:selected.kind,objectId:selected.objectId,name,description,bump,
    ...(destination === 'fork' ? {destination: 'fork' as const} : {}),
    ...(desktop ? {memberModes} : {}),
    ...(visibility==='default' ? {} : {createPrivate:visibility==='private'}),
    ...(repository.trim() ? {repository:repository.trim()} : directUpstreamRepo ? {
      repository: directUpstreamRepo.repository,
      ...(directUpstreamRepo.path !== '.' ? {path: directUpstreamRepo.path} : {}),
    } : {}),
    ...(selected.kind==='desktop' && includeLayout ? {includeCanvasLayout:true} : {})};
  const prepare = () => act(async()=>{
    if(!publishInput)return;
    const result=await rpc('market.publishPrepare',publishInput);
    if(alive.current)setPreview(result);
  });
  const contributionInput = selected && membersReady && contributionSelections.length ? {
    kind: selected.kind,
    objectId: selected.objectId,
    name: contribTitle,
    description: contribNote,
    selections: contributionSelections,
    ...(desktop ? { memberModes, ...(includeLayout ? { includeCanvasLayout: true } : {}) } : {}),
  } : undefined;
  const prepareContribution = () => act(async () => {
    if (!contributionInput) return;
    const result = await rpc('market.contributePrepare', contributionInput);
    if (alive.current) setPreview(result);
  });
  const submitContributionDirect = () => act(async () => {
    if (!contributionInput) return;
    const result = await rpc('market.contributePrepare', contributionInput);
    await rpc('market.publishSubmit', { id: result.id });
  });
  const submit = (item:PublicationPreview) => act(async()=>{await rpc('market.publishSubmit',{id:item.id,...(item.replacement ? {replaceCommit:item.replacement.commit} : {})});if(alive.current){setPreview(undefined);setFile(undefined);}});
  const publish = () => act(async()=>{
    if(!publishInput)return;
    const result=await rpc('market.publishPrepare',publishInput);
    if(result.replacement) { if(alive.current)setPreview(result); return; }
    await rpc('market.publishSubmit',{id:result.id});
  });
  const resume = (id:string) => act(async()=>{const result=await rpc('market.publishPreview',{id});if(alive.current)setPreview(result);});
  const inspect = (path:string) => act(async()=>{if(!preview)return;const next=await rpc('market.publishFile',{id:preview.id,path});if(alive.current)setFile(next);});

  const renderDesktopMembers = (allowSwitchToNote: boolean) => desktop && (
    <div className="market-publish-group">
      {members && members.length > 0 && <>
        <span className="market-label">{ui('桌面里的便笺')}</span>
        <div className="market-publish-members">
          {members.map(member => <div key={member.noteId} className="market-publish-member">
            <strong>{member.name}</strong>
            {member.state === 'published' ? <Select value={memberModes[member.noteId] ?? (member.fixed ? 'fixed' : 'latest')} disabled={busy} onValueChange={value => {
              if (value === 'latest' || value === 'fixed' || value === 'embed') setMemberModes(modes => ({ ...modes, [member.noteId]: value }));
            }}>
              <SelectTrigger aria-label={ui('获取方式')}><SelectValue /></SelectTrigger>
              <SelectContent><span>
                <SelectItem value="latest">{ui('跟随后续更新')}</SelectItem>
                {member.version && <SelectItem value="fixed">{ui('固定当前版本（{p0}）', { p0: member.version })}</SelectItem>}
                <SelectItem value="embed">{ui('直接打包进桌面')}</SelectItem>
              </span></SelectContent>
            </Select> : member.state === 'edited' ? <div className="market-publish-member-edit">
              <p className="market-publish-help">{ui('这张便笺有本地修改，先单独发布它，或勾选直接打包进桌面。')}</p>
              <div className="market-publish-member-actions">
                <Label className="flex items-center gap-2">
                  <Checkbox checked={memberModes[member.noteId] === 'embed'} disabled={busy} onCheckedChange={checked => setMemberModes(modes => {
                    const next = { ...modes };
                    if (checked === true) next[member.noteId] = 'embed';
                    else delete next[member.noteId];
                    return next;
                  })} />
                  <span>{ui('直接打包进桌面')}</span>
                </Label>
                {allowSwitchToNote && targets.some(t => t.kind === 'note' && t.objectId === member.noteId) && (
                  <Button size="sm" variant="ghost" disabled={busy} onClick={() => selectTarget(targets.find(t => t.kind === 'note' && t.objectId === member.noteId))}>{ui('先单独发布便笺')}</Button>
                )}
              </div>
            </div> : <p className="market-publish-help">{ui('将直接随桌面一起打包。')}</p>}
          </div>)}
        </div>
      </>}
      <Label className="flex items-center gap-2">
        <Checkbox aria-label={ui('同时保存当前桌面排版位置')} checked={includeLayout} disabled={busy} onCheckedChange={checked => setIncludeLayout(checked === true)} />
        <span>{ui('同时保存当前桌面排版位置')}</span>
      </Label>
    </div>
  );

  const renderJob = (job:PublicationJob) => <div className="market-job market-publish-job" data-status={job.status} key={job.id}>
    <div className="market-job-copy">
      <span className="market-publish-job-head"><strong className="market-job-title">{job.name}</strong><StatusBadge tone={JOB_TONE[job.status]} dot={job.status==='running'} live={job.status==='running'}>{jobStatus(job.status, job.destination)}</StatusBadge></span>
      <p role="status">{friendlyStage(job.stage)}</p>
      {job.error&&<p className="market-error">{friendlyJobError(job.error)}</p>}
      {job.authorization&&<DesktopImportAuthorization purpose="publish" heading={false} authorizations={[job.authorization]}/>}
      {job.prUrl ? <p className="market-publish-pr"><ExternalAnchor href={job.prUrl}>{ui('查看提交进度')}</ExternalAnchor></p>
        : job.source&&job.repository&&<p className="market-publish-pr"><ExternalAnchor href={job.repository}>{ui('打开作品主页')}</ExternalAnchor></p>}
    </div>
    {['draft','failed','interrupted'].includes(job.status)&&<Button size="sm" variant="secondary" disabled={busy} onClick={()=>void resume(job.id)}>{job.status==='draft'?ui('继续确认'):ui('重试')}</Button>}
  </div>;

  const activeAuthJobs = (jobs.value ?? []).filter(job => Boolean(job.authorization));
  const historyJobs = (jobs.value ?? []).filter(job => !job.authorization);
  const currentJob = preview ? jobs.value?.find(job=>job.id===preview.id) ?? preview.job : undefined;
  const submitted = currentJob && ['running','published'].includes(currentJob.status);
  const kindLabel = (kind:PublicationTarget['kind']) => kind==='desktop'?ui('桌面'):kind==='mascot'?ui('形象'):ui('便笺');
  const isContributePreview = preview?.destination === 'contribute';
  const isUpdatingExisting = destination === 'release' && Boolean(selected?.publishedRepository || hasForeignUpstream);
  const fileStatusTone = (status: 'added' | 'modified' | 'deleted'): StatusTone => status === 'added' ? 'success' : status === 'deleted' ? 'danger' : 'accent';
  const fileStatusLabel = (status: 'added' | 'modified' | 'deleted') => status === 'added' ? ui('新增') : status === 'deleted' ? ui('已移除') : ui('修改');

  return <div className="market-publish">
    <div className="market-toolbar"><Button size="sm" variant="ghost" onClick={back}><ArrowLeft size={15}/>{file?ui('返回核对清单'):preview?ui('返回修改'):ui('返回')}</Button><strong className="market-publish-title">{ui('分享与发布')}</strong></div>
    <div className="market-publish-scroll overflow-auto">
      {error&&<div className="market-publish-notice"><FeedbackNotice tone="warning" message={error} onClose={()=>setError(undefined)}/></div>}
      {activeAuthJobs.length > 0 && <div className="market-publish-notice">
        <DesktopImportAuthorization purpose="publish" authorizations={activeAuthJobs.map(job => job.authorization!)} />
      </div>}
      {loading?<div className="market-detail-loading" role="status"><LoaderCircle size={16} className="animate-spin" /></div>:file?<section className="market-publish-form">
        <h4 className="market-publish-file-name"><FileText size={15} aria-hidden="true"/>{file.path}</h4>
        <pre className="market-publish-file">{file.content??ui('此文件无法直接预览文字内容。')}</pre>
      </section>:preview?<section className="market-publish-form">
        <header className="market-publish-hero">
          <span className="ui-tile" data-tone="neutral"><NoteIcon icon={preview.icon??undefined} size={22}/></span>
          <span><h3>{preview.name}</h3>{preview.description && <p>{preview.description}</p>}</span>
          <StatusBadge>{kindLabel(preview.kind)}</StatusBadge>
        </header>
        <dl className="market-publish-facts">
          <div><dt>{ui('本次操作')}</dt><dd>{isContributePreview ? ui('发送给原作者确认') : ui('发布新内容')}</dd></div>
          {!isContributePreview && <div><dt>{ui('可见范围')}</dt><dd>{preview.createPrivate ? ui('仅受邀或内部成员可见') : ui('所有人可见')}</dd></div>}
        </dl>
        <section>
          <h4 className="market-label">{ui('包含内容（{p0} 项）',{p0:preview.files.length})}</h4>
          <div className="market-publish-files">{preview.files.map((row) =><Button key={row.path} variant="ghost" onClick={()=>void inspect(row.path)}><FileText size={15} aria-hidden="true"/><span>{row.path}</span><ChevronRight size={14} aria-hidden="true"/></Button>)}</div>
        </section>
        <ProviderConnectionNotice publishing/>
        {preview.replacement&&<FeedbackNotice tone="warning" message={ui('目标位置已有「{p0}」，确认后将替换为当前内容。',{p0:preview.replacement.marketId})}/>}
        <Button variant="default" disabled={busy||!!submitted} onClick={()=>void submit(preview)}>{busy?<LoaderCircle size={16} className="animate-spin" />:isContributePreview?<Send size={16}/>:<Upload size={16}/>} {preview.replacement?ui('确认替换并发布'):isContributePreview?ui('确认提交给原作者'):ui('确认发布')}</Button>
        {currentJob && !currentJob.authorization && renderJob(currentJob)}
      </section>:!targets.length ? <>
        <PanelEmpty icon={<Sparkles size={20} />} title={ui('还没有可发布的内容')} body={ui('先在桌面上制作并启用一张便笺，再来这里分享给别人。')} />
        {historyJobs.length>0&&<section className="market-publish-form market-publish-history ui-separated-top" aria-label={ui('最近记录')}><h4 className="market-label">{ui('最近记录')}</h4><div className="market-jobs">{historyJobs.map(renderJob)}</div></section>}
      </> : <>
        <section className="market-publish-form">
          <div className="grid gap-2">
            <Select value={target?? undefined} disabled={busy} onValueChange={(value) =>{if(typeof value!=='string')return;selectTarget(targets.find((row) =>row.kind+':'+row.objectId===value));}}>
              <Label>{ui('要分享的内容')}</Label><SelectTrigger aria-label={ui('要分享的内容')}><SelectValue /></SelectTrigger>
              <SelectContent><span>{targets.map((row) =><SelectItem key={row.kind+':'+row.objectId} value={row.kind+':'+row.objectId} textValue={row.name} className="market-publish-target"><NoteIcon icon={row.icon??undefined} size={18}/><span>{row.name}</span><StatusBadge>{kindLabel(row.kind)}</StatusBadge></SelectItem>)}</span></SelectContent>
            </Select>
          </div>

          {hasForeignUpstream && <div className="grid gap-2">
            <Label>{ui('你想怎么做')}</Label>
            <div className="market-publish-choices" role="radiogroup" aria-label={ui('你想怎么做')}>
              {inspection?.canPushUpstream && (
                <button type="button" role="radio" className="market-publish-choice" aria-checked={destination === 'release'} data-selected={destination === 'release' || undefined} disabled={busy} onClick={() => switchDestination('release')}>
                  <span className="market-publish-choice-head">
                    <strong>{ui('直接发布更新')}</strong>
                    {destination === 'release' && <Check size={15} aria-hidden="true" />}
                  </span>
                  <small>{ui('你有维护权限，发布后所有人都能收到这次更新')}</small>
                </button>
              )}
              <button type="button" role="radio" className="market-publish-choice" aria-checked={destination === 'contribute'} data-selected={destination === 'contribute' || undefined} disabled={busy} onClick={() => switchDestination('contribute')}>
                <span className="market-publish-choice-head">
                  <strong>{ui('把改进发给原作者')}</strong>
                  {destination === 'contribute' && <Check size={15} aria-hidden="true" />}
                </span>
                <small>{ui('提交你的修改建议，原作者确认后会更新给所有人')}</small>
              </button>
              <button type="button" role="radio" className="market-publish-choice" aria-checked={destination === 'fork'} data-selected={destination === 'fork' || undefined} disabled={busy} onClick={() => switchDestination('fork')}>
                <span className="market-publish-choice-head">
                  <strong>{ui('另存为我的作品')}</strong>
                  {destination === 'fork' && <Check size={15} aria-hidden="true" />}
                </span>
                <small>{ui('不影响原作品，单独保存一份属于你的独立版本')}</small>
              </button>
            </div>
          </div>}

          {destination === 'contribute' && selected?.upstream ? <>
            <Label className="grid gap-2">
              <span>{ui('这次改了什么')}</span>
              <Input maxLength={100} placeholder={ui('一句话说明你的改进，例如：优化界面布局')} value={contribTitle} onChange={(event) => setContribTitle(event.currentTarget.value)} disabled={busy} />
            </Label>
            <Label className="grid gap-2">
              <span>{ui('补充说明（选填）')}</span>
              <Textarea maxLength={1000} rows={2} placeholder={ui('可选：告诉原作者为什么做这个调整')} value={contribNote} onChange={(event) => setContribNote(event.currentTarget.value)} disabled={busy} />
            </Label>
            {renderDesktopMembers(false)}

            <div className="market-publish-changes">
              {inspecting ? (
                <div className="market-publish-changes-status" role="status">
                  <LoaderCircle size={15} className="animate-spin" />
                  <span>{ui('正在检查你的修改…')}</span>
                </div>
              ) : inspection && !inspection.files.length ? (
                <div className="market-publish-changes-head">
                  <p className="market-publish-help" role="status">{ui('当前内容与原作品一致，还没有可提交的修改。')}</p>
                  <Button size="sm" variant="ghost" disabled={busy} onClick={() => loadContribution(selected, includeLayout, memberModes)}>
                    <RefreshCw size={14} />{ui('重新检查')}
                  </Button>
                </div>
              ) : inspection ? <>
                <div className="market-publish-changes-head">
                  <div className="market-publish-changes-copy">
                    <strong>{ui('已包含 {p0} 处修改', { p0: contributionSelections.length })}</strong>
                    <small>{allChangesSelected ? ui('默认包含你的全部改动') : ui('已按你的勾选筛选改动')}</small>
                  </div>
                  <div className="market-publish-changes-actions">
                    <Button size="sm" variant="ghost" disabled={busy} onClick={() => setPickingChanges(open => !open)}>
                      {pickingChanges ? ui('收起明细') : ui('挑选修改')}
                    </Button>
                    <button type="button" className="icon-button" aria-label={ui('重新检查')} disabled={busy} onClick={() => loadContribution(selected, includeLayout, memberModes)}>
                      <RefreshCw size={14} />
                    </button>
                  </div>
                </div>
                {pickingChanges && <div className="market-contribute-list">
                  {inspection.files.map(change => {
                    const allHunks = change.hunks.map(h => h.index);
                    const chosen = selectedHunks[change.path] ?? [];
                    const fileChecked = chosen.length > 0;
                    return <div key={change.path} className="market-contribute-file">
                      <Label className="flex items-center gap-2">
                        <Checkbox
                          aria-label={change.path}
                          checked={fileChecked}
                          disabled={busy}
                          onCheckedChange={checked => toggleFileSelection(change.path, allHunks, checked === true)}
                        />
                        <span className="market-contribute-path">{change.path}</span>
                        <StatusBadge tone={fileStatusTone(change.status)}>{fileStatusLabel(change.status)}</StatusBadge>
                      </Label>
                      {change.hunks.length > 1 && change.hunks.map(hunk => (
                        <div key={hunk.index} className="market-contribute-hunk">
                          <Label className="flex items-center gap-2">
                            <Checkbox
                              aria-label={`${change.path} #${hunk.index + 1}`}
                              checked={chosen.includes(hunk.index)}
                              disabled={busy}
                              onCheckedChange={checked => toggleHunkSelection(change.path, hunk.index, checked === true)}
                            />
                            <small>{ui('第 {p0} 处改动', { p0: hunk.index + 1 })}</small>
                          </Label>
                          <pre className="market-publish-file">{hunk.lines.join('\n')}</pre>
                        </div>
                      ))}
                    </div>;
                  })}
                </div>}
              </> : (
                <div className="market-publish-changes-head">
                  <span />
                  <Button size="sm" variant="ghost" disabled={busy} onClick={() => loadContribution(selected, includeLayout, memberModes)}>
                    <RefreshCw size={14} />{ui('重新检查')}
                  </Button>
                </div>
              )}
            </div>

            <ProviderConnectionNotice publishing/>
            <Button variant="default" disabled={busy || inspecting || !membersReady || !contribTitle.trim() || !contributionSelections.length} onClick={() => void submitContributionDirect()}>
              {busy ? <LoaderCircle size={16} className="animate-spin" /> : <Send size={16} />} {ui('提交给原作者')}
            </Button>
            <div className="market-publish-secondary">
              <Button size="sm" variant="ghost" disabled={busy || inspecting || !membersReady || !contribTitle.trim() || !contributionSelections.length} onClick={() => void prepareContribution()}>
                <FileText size={15} /> {ui('提交前核对内容')}
              </Button>
            </div>
          </> : <>
            <Label className="grid gap-2"><span>{ui('名称')}</span><Input maxLength={100} value={name} onChange={(event) => setName(event.currentTarget.value)} disabled={busy} /></Label>
            <Label className="grid gap-2"><span>{ui('一句话介绍')}</span><Textarea maxLength={300} rows={2} placeholder={ui('简单说说它能帮别人做什么')} value={description} onChange={(event) => setDescription(event.currentTarget.value)} disabled={busy} /></Label>
            {renderDesktopMembers(true)}

            <div className="market-publish-more">
              <button type="button" className="market-publish-more-toggle" aria-expanded={showMoreOptions} onClick={() => setShowMoreOptions(open => !open)}>
                {showMoreOptions ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronRight size={14} aria-hidden="true" />}
                <span>{showMoreOptions ? ui('收起更多选项') : ui('更多选项')}</span>
              </button>
              {showMoreOptions && <div className="market-publish-more-body">
                <div className="grid gap-2">
                  <Select value={bump} disabled={busy} onValueChange={(value) =>{if(value==='patch'||value==='minor'||value==='major')setBump(value);}}>
                    <Label>{ui('更新幅度')}</Label><SelectTrigger aria-label={ui('更新幅度')}><SelectValue /></SelectTrigger>
                    <SelectContent><span>
                      <SelectItem value="patch">{ui('日常改进（默认）')}</SelectItem>
                      <SelectItem value="minor">{ui('新增功能')}</SelectItem>
                      <SelectItem value="major">{ui('重大改版')}</SelectItem>
                    </span></SelectContent>
                  </Select>
                </div>
                <div className="grid gap-2">
                  <Select value={visibility} disabled={busy} onValueChange={(value) =>{if(value==='default'||value==='private'||value==='public')setVisibility(value);}}>
                    <Label>{ui('可见范围')}</Label><SelectTrigger aria-label={ui('可见范围')}><SelectValue /></SelectTrigger>
                    <SelectContent><span>
                      <SelectItem value="default">{ui('自动匹配（默认）')}</SelectItem>
                      <SelectItem value="private">{ui('仅受邀或内部成员可见')}</SelectItem>
                      <SelectItem value="public">{ui('所有人可见')}</SelectItem>
                    </span></SelectContent>
                  </Select>
                </div>
                {!(hasForeignUpstream && destination === 'release') && (
                  <Label className="grid gap-2">
                    <span>{ui('指定保存链接（选填）')}</span>
                    <Input placeholder="https://..." value={repository} onChange={(event) => setRepository(event.currentTarget.value)} disabled={busy} />
                    <p className="market-publish-help">{ui('一般留空即可，系统会自动为你保存和更新')}</p>
                  </Label>
                )}
              </div>}
            </div>

            {selected && <ProviderConnectionNotice publishing/>}
            <Button variant="default" disabled={busy||!publishInput||!name.trim()} onClick={()=>void publish()}>{busy?<LoaderCircle size={16} className="animate-spin" />:<Upload size={16}/>} {destination === 'fork' ? ui('保存为我的作品') : isUpdatingExisting ? ui('发布更新') : ui('立即发布')}</Button>
            <div className="market-publish-secondary">
              <Button size="sm" variant="ghost" disabled={busy||!publishInput||!name.trim()} onClick={()=>void prepare()}><FileText size={15}/> {ui('发布前核对内容')}</Button>
              {canList && <Button size="sm" variant="secondary" disabled={busy||!name.trim()||!description.trim()} onClick={()=>void submitListing()}>{ui('同步到市场目录')}</Button>}
            </div>
            {listing?.prUrl && <p className="market-publish-help"><ExternalAnchor href={listing.prUrl}>{ui('查看市场申请进度')}</ExternalAnchor></p>}
            {listing?.unchanged && <p className="market-publish-help" role="status">{ui('市场展示信息已是最新。')}</p>}
          </>}
        </section>
        {historyJobs.length>0&&<section className="market-publish-form market-publish-history ui-separated-top" aria-label={ui('最近记录')}><h4 className="market-label">{ui('最近记录')}</h4><div className="market-jobs">{historyJobs.map(renderJob)}</div></section>}
        {jobs.error&&<p className="market-error">{jobs.error}</p>}
      </>}
    </div>
  </div>;
}

const JOB_TONE:Record<PublicationJob['status'],StatusTone> = {draft:'neutral',running:'accent',failed:'danger',interrupted:'warning',published:'success'};
function jobStatus(status:PublicationJob['status'], destination?: PublicationDestination) {
  return status==='draft'?ui('待确认'):status==='running'?ui('正在处理'):status==='failed'?ui('未完成'):status==='interrupted'?ui('已中断'):destination==='contribute'?ui('已发给原作者'):ui('已发布');
}

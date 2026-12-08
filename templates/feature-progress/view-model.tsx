import {useMatch, useNavigate, useSearchParams} from 'react-router';
import {noteHref} from '@realiz3r/worka-runtime';
import {useFeatureNavigation,renderBadge} from './view-presentation';
import {getLocale,isCommandOutcomeError,type OutputOf} from '@realiz3r/worka-runtime';
import {useMutation, useNote, useRouteSearch, useUi, type ActionOutcome, type QueryResult} from '@realiz3r/worka-react';
import {ui} from './messages';
import { useEffect, useState } from "react";


import type {z} from '@realiz3r/worka-runtime';
import {gameCandidateInputSchema,type viewSchema,type gameCandidateSchema,type externalLinkSchema,type prSchema,type gameAdoptionSchema} from './schemas';
type TrackerState=z.infer<typeof viewSchema>;
export type FeatureItem=TrackerState['features'][number];
export type FeatureLink=FeatureItem['links'][number];
export type GameCandidate=z.infer<typeof gameCandidateSchema>;
export type ItemLink=z.infer<typeof externalLinkSchema>&Partial<Pick<z.infer<typeof prSchema>,'number'|'state'>>;

type CandidateInput=z.infer<typeof gameCandidateInputSchema>;
type CandidateReceipt=z.infer<typeof gameAdoptionSchema>;
type ArchiveInput={id:string;archived:boolean};
type ArchiveReceipt=OutputOf<typeof import('./actions').setArchiveStatus>;
const candidateKey = (input:Pick<CandidateInput,'projectId'|'productionId'|'candidateId'>) => JSON.stringify([input.projectId,input.productionId,input.candidateId]);
const candidateInput = (candidate:GameCandidate) => gameCandidateInputSchema.safeParse({...candidate,candidateId:candidate.id});
const candidateError = (candidate:GameCandidate) => {
  const input=candidateInput(candidate);
  return !input.success?input.error.message:candidate.status==='adopted'&&!candidate.adoptionId?ui("缺少采用记录，无法撤销"):'';
};
const candidateMatches = (candidate:GameCandidate|undefined,input:CandidateInput,status:'adopted'|'undone',adoptionId?:string) =>
  candidate?.id===input.candidateId && (['projectId','productionId','featureId','candidateHash','targetBaseRevision','validationManifest'] as const).every(key=>candidate[key]===input[key]) &&
  candidate.status===status && Boolean(candidate.adoptionId) && (!adoptionId || candidate.adoptionId===adoptionId);
const candidateReceiptMatches = (receipt:CandidateReceipt,input:CandidateInput,status:'adopted'|'undone',adoptionId?:string) =>
  candidateMatches(receipt?.candidate,input,status,adoptionId) && (!receipt.adoptionId || receipt.adoptionId===receipt.candidate.adoptionId);
const candidateViewMatches = (view:TrackerState,input:CandidateInput,receipt:CandidateReceipt|undefined,status:'adopted'|'undone',adoptionId?:string) =>
  view.features.some(feature=>feature.gameCandidates.some(candidate=>candidateMatches(candidate,input,status,
    adoptionId || (receipt && candidateReceiptMatches(receipt,input,status) ? receipt.candidate.adoptionId : undefined))));
const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);
const verificationDetail = (error: unknown) => error === undefined ? ui("操作回执无法核对") : isCommandOutcomeError(error)
  ? ui("执行 {p0}：{p1}", {p0:error.executionId,p1:error.message}) : errorMessage(error);
const archiveNotice = (outcome:ActionOutcome<ArchiveInput,ArchiveReceipt>,title:string) => {
  if(outcome.dismissed || outcome.pending)return '';
  const receipt=outcome.result,operation=outcome.input.archived?ui("归档"):ui("恢复");
  const event=receipt?.receiptVerified && receipt.event.status==='failed' ? ui("；关联归档事件发布失败：{p0}",{p0:receipt.event.error.message})
    : receipt?.receiptVerified && receipt.event.status==='unconfirmed' ? ui("；关联归档事件结果待核实：{p0}",{p0:verificationDetail(receipt.event.error)}) : '';
  if(outcome.needsVerification)return (outcome.receiptConfirmed
    ? ui("「{p0}」已保存，页面回读待刷新：{p1}",{p0:title,p1:errorMessage(outcome.readError||ui("回读尚未确认目标状态"))})
    : ui("「{p0}」的{p1}结果待核实，不会自动重试：{p2}",{p0:title,p1:operation,p2:receipt?.event.status==='not-published'?receipt.event.reason:verificationDetail(outcome.error)}))+event;
  if(!outcome.stateConfirmed && !outcome.receiptConfirmed)return ui("「{p0}」{p1}未完成：{p2}",{p0:title,p1:operation,p2:verificationDetail(outcome.error)});
  if(event)return ui("「{p0}」已保存归档",{p0:title})+event;
  if(outcome.receiptConfirmed && !outcome.currentMatches)return ui("「{p0}」已保存，当前记录已变化",{p0:title});
  if(outcome.stateConfirmed && outcome.receiptConfirmed && outcome.readError)return ui("已核对功能状态，页面已更新");
  return outcome.stateConfirmed && !outcome.receiptConfirmed
    ? ui("「{p0}」的{p1}状态已核对；操作回执不可用",{p0:title,p1:operation}) : '';
};
const candidateNotice = (outcome:ActionOutcome<CandidateInput,CandidateReceipt>,operation:string) => {
  if(outcome.dismissed || outcome.pending)return '';
  if(outcome.needsVerification)return outcome.receiptConfirmed
    ? ui("{p0}已完成，页面回读待刷新：{p1}",{p0:operation,p1:errorMessage(outcome.readError||ui("回读尚未确认目标状态"))})
    : ui("{p0}结果待核实，不会自动重试：{p1}",{p0:operation,p1:verificationDetail(outcome.error)});
  if(!outcome.stateConfirmed && !outcome.receiptConfirmed)return ui("{p0}未完成：{p1}",{p0:operation,p1:verificationDetail(outcome.error)});
  if(outcome.receiptConfirmed && !outcome.currentMatches)return ui("{p0}已完成，当前记录已变化",{p0:operation});
  return outcome.stateConfirmed && outcome.receiptConfirmed && outcome.readError ? ui("已核对候选状态，页面已更新")
    : outcome.stateConfirmed && !outcome.receiptConfirmed ? ui("候选状态已核对；操作回执不可用") : '';
};

export const gameCandidateLabel = (candidate: GameCandidate) => candidate.kind === 'deck' ? ui("牌组 {p0}", { p0: candidate.targetId }) : candidate.kind === 'story' ? ui("剧情 {p0}", { p0: candidate.targetId })
  : candidate.kind === 'documents' ? ui("资料 {p0}", { p0: candidate.targetId }) : ui("卡牌 {p0}", { p0: candidate.cardId });

export const COPY_ENVIRONMENTS = ["dev", "pre", "main"] as const;
export type CopyRange = (typeof COPY_ENVIRONMENTS)[number] | "all";

function buildFeatureCopyText(feature: FeatureItem, range: CopyRange) {
  const entries: string[] = [];
  const seen = new Set<string>();

  for (const link of feature.links ?? []) {
    const branchByEnvironment = COPY_ENVIRONMENTS.map((environment) =>
      link.envBranches?.[environment]?.branch || environment
    );
    const branchRank = new Map<string, number>();
    branchByEnvironment.forEach((branch, index) => {
      if (!branchRank.has(branch)) branchRank.set(branch, index);
    });

    const appendPr = (pr: ItemLink & { branch?: string }) => {
      if (!pr.url || pr.state === "merged") return;
      const key = JSON.stringify([link.repo, pr.url]);
      if (seen.has(key)) return;
      seen.add(key);
      entries.push(pr.url);
    };

    if (range === "all") {
      const prs = [...(link.allPrs ?? [])].sort((a, b) => {
        const branchA = a.branch || ui("未知分支");
        const branchB = b.branch || ui("未知分支");
        return (branchRank.get(branchA) ?? COPY_ENVIRONMENTS.length) -
          (branchRank.get(branchB) ?? COPY_ENVIRONMENTS.length) ||
          branchA.localeCompare(branchB) || (a.number ?? 0) - (b.number ?? 0);
      });
      for (const pr of prs) {
        appendPr(pr);
      }
    } else {
      const branchData = link.envBranches?.[range];
      for (const pr of branchData?.prs ?? []) {
        appendPr(pr);
      }
    }
  }

  const sections = [ui("Feature 内容\n{p0}", { p0: feature.title })];
  sections.push(ui("PR 链接：\n{p0}", { p0: entries.length ? entries.join("\n") : ui("无该范围内的 PR") }));
  return { text: sections.join("\n\n"), count: entries.length };
}

/** Coarse relative age for record timestamps; omitted when the record has no valid time. */
export function RecordedAge({at}:{at?:string}) {
  const {format:{relativeTime}}=useUi();
  const time=at?Date.parse(at):NaN;
  if(!Number.isFinite(time))return null;
  const seconds=Math.round((time-Date.now())/1000), size=Math.abs(seconds);
  const [value,unit]:[number,Intl.RelativeTimeFormatUnit]=size<3600?[Math.round(seconds/60),'minute']:size<86400?[Math.round(seconds/3600),'hour']:size<86400*30?[Math.round(seconds/86400),'day']:size<86400*365?[Math.round(seconds/(86400*30)),'month']:[Math.round(seconds/(86400*365)),'year'];
  return <span title={new Date(time).toLocaleString(getLocale())}>{ui.rich("首次记录于 {p0}", { p0: relativeTime(value,unit,{numeric:'auto'}) })}</span>;
}
export function useFeatureView() {
  useUi(ui);
  const {metadata,actions,useQuery,usePagedQuery,host:workbench}=useNote<typeof import("./actions")>();
  const navigate=useNavigate();
  const [params,setParams]=useSearchParams();
  const searchInput=useRouteSearch();
  type Filter='all'|'has-links'|'pending'|'merged'|'archived';
  const rawFilter=params.get('filter');
  const filter:Filter=rawFilter==='has-links'||rawFilter==='pending'||rawFilter==='merged'||rawFilter==='archived'?rawFilter:'all';
  const cursor=params.get('cursor') ?? undefined;
  const setFilter=(value:Filter)=>setParams(()=>{const next=searchInput.params();if(value==='all')next.delete('filter');else next.set('filter',value);next.delete('cursor');return next;});
  const appliedSearch=params.get('q')??'';
  const search=searchInput.value;
  const setSearch=searchInput.setValue;
  const pageSearch=searchInput.params().toString();
  const route=useMatch('/notes/:noteId/features/:featureId');
  const creating=Boolean(useMatch('/notes/:noteId/new'));
  const recordId=route?.params.featureId;
  const query=usePagedQuery('pagedView',{filter,search:appliedSearch}, {
    url: true,
    prepare:({refresh})=>refresh ? actions.syncSnapshots({}) : actions.syncSnapshots({onlyIfMissing:true}),
  });
  const resource=query;
  const data:Partial<TrackerState>&{next?:string}=resource.data??{};
  const verifyIds=[...new Set([...(data.features??[]).map(feature=>feature.id),...(recordId?[recordId]:[])])].sort();
  const verify=useQuery('pagedView',{ids:verifyIds},{enabled:verifyIds.length>0});
  const verifyReady=Boolean(verify.data && !verify.loading);
  const verifiedFeature=(id:string)=>verifyReady && Boolean(verify.data?.features.some(feature=>feature.id===id));
  const refreshAction = useMutation(actions.refresh, {query:resource});
  const refreshing = refreshAction.status === 'pending';
  const {navigationError,openExecutionDesk,hasExecutionDesk}=useFeatureNavigation();
  const archiveAction=useMutation(actions.setArchiveStatus, {query:verify,key:input=>input.id,
    receiptConfirmed:receipt=>receipt.receiptVerified,confirm:(view,input)=>view.features.some(feature=>feature.id===input.id&&feature.archived===input.archived)});
  const confirmAction=useMutation(actions.confirmGameCandidate, {query:verify,key:candidateKey,
    receiptConfirmed:(receipt,input)=>candidateReceiptMatches(receipt,input,'adopted'),confirm:(view,input,receipt)=>candidateViewMatches(view,input,receipt,'adopted')});
  const undoAction=useMutation(actions.undoGameCandidate, {query:verify,key:candidateKey,
    receiptConfirmed:(receipt,input)=>candidateReceiptMatches(receipt,input,'undone',input.adoptionId),confirm:(view,input,receipt)=>candidateViewMatches(view,input,receipt,'undone',input.adoptionId)});
  const nextPage=query.next;
  const previousPage=query.previous;
  const firstPage=query.reset;
  const openFeature=(id:string)=>void navigate({pathname:noteHref(metadata.id,'/features/'+encodeURIComponent(id).replace(/~/g,'%7E')),search:searchInput.params().toString()});
  const closeFeature=()=>void navigate({pathname:noteHref(metadata.id,'/'),search:searchInput.params().toString()});
  const setCreating=(update:boolean|((previous:boolean)=>boolean))=>{const value=typeof update==='function'?update(creating):update;void navigate({pathname:noteHref(metadata.id,value?'/new':'/'),search:searchInput.params().toString()});};
  const [openDocs, setOpenDocs] = useState<Record<string, boolean>>({});
  const [allCollapsed, setAllCollapsed] = useState(false);
  const [copyFeedback, setCopyFeedback] = useState<Record<string, { message: string; error: boolean }>>({});
  const handleRefresh = () => refreshAction.mutate({});
  const handleCopyFeature = async (feature: FeatureItem, range: CopyRange) => {
    const { text, count } = buildFeatureCopyText(feature, range);
    try {
      await workbench.copyText(text);
      setCopyFeedback((previous) => ({
        ...previous,
        [feature.id]: { message: count ? ui("已复制 {p0} 个 PR", { p0: count }) : ui("已复制文案（无 PR）"), error: false },
      }));
    } catch (error) {
      console.error(error);
      setCopyFeedback((previous) => ({ ...previous, [feature.id]: { message: ui("复制失败，请重试"), error: true } }));
    }
  };



  const handleArchiveToggle = (feature:FeatureItem) => archiveAction.mutate({id:feature.id,archived:!feature.archived});
  const toggleDoc = (id:string) => setOpenDocs(previous=>({...previous,[id]:!previous[id]}));
  const candidateBlocked = (candidate:GameCandidate) => {
    const key=candidateKey({...candidate,candidateId:candidate.id});
    return !verifiedFeature(candidate.featureId) || Boolean(candidateError(candidate)) || [confirmAction.statusFor(key),undoAction.statusFor(key)].some(status=>status==='pending'||status==='unknown');
  };
  const candidateAction = (candidate:GameCandidate,operation:'confirm'|'undo') => {
    if(candidateBlocked(candidate))return;
    const checked=candidateInput(candidate);
    if(!checked.success || (operation==='undo'&&!candidate.adoptionId))return;
    setOpenDocs(previous=>({...previous,[candidate.featureId]:true}));
    return operation==='confirm'?confirmAction.mutate(checked.data):undoAction.mutate({...checked.data,adoptionId:candidate.adoptionId!});
  };
  const features = (data.features ?? []).map(feature=>verify.data?.features.find(current=>current.id===feature.id) ?? feature);
  const locationTarget=verify.data?.features.find(feature=>feature.id===recordId);
  const locationMissing=!!recordId&&!verify.loading&&!verify.error&&!locationTarget;
  useEffect(()=>{if(locationTarget)setOpenDocs(current=>({...current,[locationTarget.id]:true}));},[recordId,locationTarget?.id]);
  const actionNotices:{id:string;message:string;dismiss:()=>void;target?:string}[]=[
    ...archiveAction.outcomes.map(outcome=>({id:`archive:${outcome.key}`,message:archiveNotice(outcome,features.find(feature=>feature.id===outcome.input.id)?.title||outcome.input.id),dismiss:()=>archiveAction.reset(outcome.key)})),
    ...confirmAction.outcomes.map(outcome=>({id:`confirm:${outcome.key}`,message:candidateNotice(outcome,ui("采用")),dismiss:()=>confirmAction.reset(outcome.key),target:`${outcome.input.projectId}/${outcome.input.productionId}/${outcome.input.candidateId}`})),
    ...undoAction.outcomes.map(outcome=>({id:`undo:${outcome.key}`,message:candidateNotice(outcome,ui("撤销采用")),dismiss:()=>undoAction.reset(outcome.key),target:`${outcome.input.projectId}/${outcome.input.productionId}/${outcome.input.candidateId}`})),
  ].filter(notice=>notice.message);
  const ledgerIssues = data?.errors ?? [];
  const compactActiveCount = data.activeCount ?? 0;
  const archivedCount = data.archivedCount ?? 0;
  const displayedFeatures = features.filter(feature=> {
    if(filter==='archived' ? !feature.archived : feature.archived)return false;
    if(filter==='has-links' && !feature.links.length)return false;
    if(filter==='pending' && !feature.links.some(link=>['dev','pre','main'].some(env=>link.envBranches[env]?.merge?.tone==='pending')))return false;
    if(filter==='merged' && !(feature.links.length && feature.totalPrs>0 && feature.mergedPrs===feature.totalPrs))return false;
    const q=appliedSearch.trim().toLowerCase();
    return !q || [feature.title,feature.summary,feature.id,feature.next,...feature.links.map(link=>link.repoName)].some(value=>String(value??'').toLowerCase().includes(q));
  });

  // Segments of one step: one anchor per PR / pipeline run / service.
  const renderSegments = (items?: ItemLink[]) => {
    if (!items || items.length === 0) return null;
    return items.map((it, idx) => {
      const toneClass = it.tone ? ` tone-${it.tone}` : "";
      return (
        <a key={idx} href={it.url} target="_blank" rel="noopener noreferrer" className={`chip-link${toneClass}`} title={it.title}>
          {it.label ?? String(idx + 1)}
        </a>
      );
    });
  };

  // One segmented chip per step: [ verdict │ source … ].
  const renderStage = (
    name: string,
    stateObj: { label: string; tone: string; stale?: boolean; hidden?: boolean } | undefined,
    segments?: React.ReactNode
  ) => {
    if (stateObj?.hidden) return null;
    const tone = stateObj?.tone || "muted";
    const label = stateObj?.label || ui("未知");
    const stale = Boolean(stateObj?.stale);
    const okPrefix = tone === "ok" ? "✓ " : "";
    return (
      <div className="stage-row">
        <span className="stage-name">{name}</span>
        <div className="stage-chip">
          <span className={`chip-status tone-${tone}`}>
            {okPrefix}{label}
            {stale ? ui(" · 缓存") : ""}
          </span>
          {segments}
        </div>
      </div>
    );
  };

  return {recordId,locationTarget,locationMissing,openFeature,closeFeature,metadata, resource, data, refreshAction, archiveAction, refreshing, navigationError, hasExecutionDesk, actionNotices, filter, setFilter, searchInputProps:searchInput.inputProps, pageSearch, search, setSearch, creating, setCreating, openDocs, setOpenDocs, allCollapsed, setAllCollapsed, copyFeedback, candidateError, candidateBlocked, handleRefresh, handleCopyFeature, openExecutionDesk, handleArchiveToggle, toggleDoc, candidateAction, features, ledgerIssues, compactActiveCount, archivedCount, displayedFeatures, verifiedFeature, verifyError:verify.error, cursor, nextPage, previousPage, firstPage, renderBadge, renderSegments, renderStage};
}

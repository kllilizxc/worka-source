import { CompactFeatureCard } from './feature-card';
import { Link } from 'react-router';
import { noteHref } from '@realiz3r/worka-runtime';
import { EmptyState, QueryState, RelatedRecords } from "@realiz3r/worka-react";
import { Button } from '@/components/ui/button';
import { ui } from "./messages";
import { useNote, useMutation } from '@realiz3r/worka-react';
import { css, SyncDiagnostics, BrandIcon, useFeatureNavigation, renderBadge } from './view-presentation';
export default function Compact() {
    const { metadata, actions, useQuery, layout } = useNote<typeof import('./actions')>();
    const query = useQuery('summary', {}, { prepare: () => actions.syncSnapshots({ onlyIfMissing: true }) });
    const resource = query;
    const data = resource.data;
    const activeFeatures = data?.features ?? [];
    const compactActiveCount = data?.activeCount ?? activeFeatures.length;
    const visibleLimit = layout.maxHeight <= 260 ? 1 : layout.maxHeight <= 340 ? 2 : 3;
    const ledgerIssues = data?.errors ?? [];
    const refreshAction = useMutation(actions.refresh, { query: resource }), refreshing = refreshAction.status === 'pending';
    const handleRefresh = () => refreshAction.mutate({});
    const { navigationError, openExecutionDesk, hasExecutionDesk } = useFeatureNavigation();
    return <QueryState query={resource}>{() => (<section className="ft-widget compact">
        <style>{css}</style>
        <header className="navbar-compact">
          <div className="brand-box">
            <BrandIcon icon={metadata.icon}/>
            <span className="brand-title">{metadata.name || ui("功能进展")}</span>
            <span className="brand-count">{ui.rich("{p0} 个功能", { p0: compactActiveCount })}</span>
          </div>
          <div className="navbar-actions">
            <span className="sync-box">
              <span className={`dot ${refreshing ? "busy" : ""}`}/>
              {refreshing ? ui("同步中...") : ui("在线")}
            </span>
            <Button size="sm" variant="ghost" disabled={refreshing} onClick={() => void handleRefresh()} aria-label={ui("刷新功能进展")}>
              <svg className={`refresh-spin ${refreshing ? "is-spinning" : ""}`} width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16m0 0h5m-5 0v5M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8m0 0h-5m5 0V3"/>
              </svg>
            </Button>
          </div>
        </header>

        {refreshAction.error && <p className="navigation-error" role="alert">{refreshAction.error.message}</p>}
        <div className="compact-card-list">
          {!activeFeatures.length && <EmptyState title={ui("还没有进行中的功能")}/>}
          {activeFeatures.slice(0, visibleLimit).map(f => <CompactFeatureCard key={f.id}
            title={<Link to={noteHref(metadata.id, '/features/' + encodeURIComponent(f.id).replace(/~/g, '%7E'))} className="feature-title" style={{ fontSize: "14px" }} title={f.title}>{f.title}</Link>}
            related={<RelatedRecords recordId={f.id}/>}
            status={renderBadge(f)}
            summary={f.summary}
          />)}
          {compactActiveCount > visibleLimit && (<div className="compact-more">
              {ui.rich("还有 {p0} 个功能，展开查看完整矩阵 ↗", { p0: compactActiveCount - visibleLimit })}</div>)}
        </div>

        <footer className="compact-footer">
          <div className="compact-footer-status">
            <SyncDiagnostics compact/>
            <span className={`compact-ledger-status${ledgerIssues.length > 0 ? " is-warning" : resource.error || data?.status === "error" ? " is-failed" : ""}`} title={ledgerIssues.length > 0 ? ui("台账 {p0} 条记录无法解析，其他记录仍可操作", { p0: ledgerIssues.length }) : resource.error || data?.status === "error" ? ui("状态同步暂不可用") : ui("功能进展自动同步")}>
              {ledgerIssues.length > 0 ? ui("台账异常 · {p0}", { p0: ledgerIssues.length }) : resource.error || data?.status === "error" ? ui("同步异常") : ui("自动同步")}
            </span>
          </div>
          <div className="compact-footer-actions">
            {hasExecutionDesk && <Button onClick={() => void openExecutionDesk()} aria-label={ui("打开执行台总览")} variant="link">
              {ui.rich("执行台总览 ↗")}</Button>}
            <a href={data?.serverUrl || "http://127.0.0.1:47831"} target="_blank" rel="noopener noreferrer">
              {ui.rich("独立看板 ↗")}</a>
          </div>
          {navigationError && <span className="navigation-error" role="alert">{ui.rich("执行台打开失败：{p0}", { p0: navigationError })}</span>}
        </footer>
      </section>)}</QueryState>;
}

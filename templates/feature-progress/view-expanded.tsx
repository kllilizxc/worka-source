import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { Input } from "@/components/ui/input";
import { Link, Outlet, useMatch, useRoutes } from 'react-router';
import { noteHref } from '@realiz3r/worka-runtime';
import { routes } from './routes';
import { css, SyncDiagnostics, BrandIcon } from './view-presentation';
import { EmptyState, NoteDialog, QueryState, RelatedRecords } from "@realiz3r/worka-react";
import { ui } from "./messages";
import { useFeatureView, RecordedAge, gameCandidateLabel, type CopyRange } from "./view-model";
import { CreateFeature } from "./feature-create";
import { FeatureHeading } from './feature-card';
import { FeatureBody } from "./feature-body";
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem } from "@/components/ui/dropdown-menu";
export default function Expanded() { return useRoutes(routes); }
export function FeatureLayout() {
    const { recordId, locationTarget, locationMissing, openFeature, closeFeature, metadata, resource, data, refreshAction, archiveAction, refreshing, navigationError, hasExecutionDesk, actionNotices, filter, setFilter, searchInputProps, pageSearch, search, setSearch, creating, setCreating, openDocs, allCollapsed, setAllCollapsed, copyFeedback, candidateError, candidateBlocked, handleRefresh, handleCopyFeature, openExecutionDesk, handleArchiveToggle, toggleDoc, candidateAction, features, ledgerIssues, compactActiveCount, archivedCount, displayedFeatures, verifiedFeature, verifyError, cursor, nextPage, previousPage, firstPage, renderBadge, renderSegments, renderStage } = useFeatureView();
    const matches = [useMatch('/notes/:noteId/'), useMatch('/notes/:noteId/features/:featureId'), useMatch('/notes/:noteId/new')];
    const renderFeature = (f: typeof features[number], detail = false) => {
        const archive = archiveAction.statusFor(f.id);
        const hasLinks = f.links && f.links.length > 0;
        const hasDoc = Boolean(f.hasBody || f.body?.trim());
        const isDocOpen = Boolean(openDocs[f.id]);
        return (<article key={f.id} className="feature-card" data-feature-id={f.id} tabIndex={-1} aria-current={recordId === f.id ? "true" : undefined}>
              <header className="card-header">
                <FeatureHeading
                  title={detail ? f.title : <Link to={{ pathname: noteHref(metadata.id, '/features/' + encodeURIComponent(f.id).replace(/~/g, '%7E')), search: pageSearch }}>{f.title}</Link>}
                  status={renderBadge(f)}
                  summary={f.summary}
                >
                  {!!f.gameCandidates?.length && <div className="feature-summary">{ui.rich("游戏创作：{p0} 个试玩候选 · {p1} 个已采用", { p0: f.gameCandidates.filter(candidate => candidate.status === 'candidate').length, p1: f.gameCandidates.filter(candidate => candidate.status === 'adopted').length })}</div>}

                  <div className="feature-meta-bar">
                    <RecordedAge at={f.createdAt}/>
                    {f.next && (<>
                        {f.createdAt && <span className="meta-dot">·</span>}
                        <span>
                          <b>{ui.rich("下一步：")}</b>
                          {f.next}
                        </span>
                      </>)}
                    {(hasDoc || Boolean(f.gameCandidates?.length)) && (<>
                        {(f.createdAt || f.next) && <span className="meta-dot">·</span>}
                        <Button size="sm" variant="ghost" className="btn-doc-toggle" aria-expanded={isDocOpen} onClick={() => toggleDoc(f.id)}>
                          {isDocOpen ? ui("收起决策与记录 ▴") : ui("查看决策与记录 ▾")}
                        </Button>
                      </>)}
                  </div>
                </FeatureHeading>

                <div className="card-header-actions">
                  <DropdownMenu>
                    <DropdownMenuTrigger className="copy-trigger" aria-label={ui("复制「{p0}」的功能内容与 PR 链接", { p0: f.title })}>
                      {ui.rich("复制文案 ")}<span aria-hidden="true">▾</span>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end">

                        <DropdownMenuItem onSelect={() => void handleCopyFeature(f, "dev")}>{ui.rich("全部 dev")}</DropdownMenuItem>
                        <DropdownMenuItem onSelect={() => void handleCopyFeature(f, "pre")}>{ui.rich("全部 pre")}</DropdownMenuItem>
                        <DropdownMenuItem onSelect={() => void handleCopyFeature(f, "main")}>{ui.rich("全部 main")}</DropdownMenuItem>
                        <DropdownMenuItem onSelect={() => void handleCopyFeature(f, "all")}>{ui.rich("全部分支")}</DropdownMenuItem>

                    </DropdownMenuContent>
                  </DropdownMenu>
                  {copyFeedback[f.id] && (<span className={`copy-feedback${copyFeedback[f.id].error ? " is-error" : ""}`} role="status">
                      {copyFeedback[f.id].message}
                    </span>)}
                  {f.execution?.noteId && f.execution.delegationId && <Link className="btn-nav" to={noteHref(f.execution.noteId, '/tasks/' + encodeURIComponent(f.execution.delegationId).replace(/~/g, '%7E'))}>{ui('对应任务 ↗')}</Link>}
                  <RelatedRecords recordId={f.id}/>
                  {f.autoArchived ? (<span className="badge-auto-archived" title={ui("关联 PR 已合并且各环境部署完成，按交付状态自动归档；交付状态回退时会自动回到进行中，因此没有手动恢复")}>
                      {ui.rich("自动归档")}</span>) : (<Button size="sm" variant="ghost" disabled={!verifiedFeature(f.id) || archive === 'pending' || archive === 'unknown'} onClick={() => void handleArchiveToggle(f)} aria-label={f.archived ? ui("恢复为进行中") : ui("归档该功能")}>
                      {archive === 'pending' ? ui("处理中…") : archive === 'unknown' ? ui("待核实") : f.archived ? ui("恢复") : ui("归档")}
                    </Button>)}
                </div>
              </header>

              {(detail || !allCollapsed) && (<div className="card-body-content">
                  {!!f.gameCandidates?.length && <div className="ft-candidates" aria-label={ui("游戏候选")}>{f.gameCandidates.filter(candidate => candidate.status === 'candidate').map(candidate => <div key={candidate.id} className="ft-candidate"><span>{ui.rich("{p0} · 版本 {p1}", { p0: gameCandidateLabel(candidate), p1: (candidate.commit ?? '').slice(0, 8) })}</span><span>{candidate.previewVerified ? ui("试玩检查已通过") : ui("等待试玩检查")}</span>{candidate.previewVerified && <Button size="sm" variant="secondary" disabled={candidateBlocked(candidate)} onClick={() => void candidateAction(candidate, 'confirm')}>{ui.rich("加入我的游戏")}</Button>}{candidateError(candidate) && <span role="alert">{candidateError(candidate)}</span>}</div>)}</div>}
                  {hasLinks ? (<div className="table-scroll">
                      <table className="matrix-table">
                        <thead>
                          <tr>
                            <th className="col-project">{ui.rich("项目 / 仓库")}</th>
                            <th className="col-env">
                              <span className="env-header-badge">
                                <span className="env-dot dev"></span>DEV
                              </span>
                            </th>
                            <th className="col-env">
                              <span className="env-header-badge">
                                <span className="env-dot pre"></span>PRE
                              </span>
                            </th>
                            <th className="col-env">
                              <span className="env-header-badge">
                                <span className="env-dot prod"></span>MAIN
                              </span>
                            </th>
                          </tr>
                        </thead>
                        <tbody>
                          {f.links.map((link) => (<tr key={link.repo}>
                              <td>
                                <div className="project-cell">
                                  {link.url ? <a href={link.url} target="_blank" rel="noopener noreferrer" className="project-name-link">
                                    <span>{link.repoNameShort}</span>
                                    <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                                      <line x1="7" y1="17" x2="17" y2="7"></line>
                                      <polyline points="7 7 17 7 17 17"></polyline>
                                    </svg>
                                  </a> : <span className="project-name-link">{link.repoNameShort}</span>}
                                  {link.mappingIssue && <div role="status">{link.mappingIssue}</div>}
                                  {link.trackingLabel && !link.mappingIssue && <div>{link.trackingLabel}</div>}
                                  <div className="project-repo-path">{link.repoName}</div>
                                  {link.branches && link.branches.length > 0 && (<div className="branch-pills">
                                      {link.branches.map((b) => (<span key={b} className="branch-tag">{b}</span>))}
                                    </div>)}
                                </div>
                              </td>

                              {(["dev", "pre", "main"] as const).map((branch) => {
                            const b = link.envBranches[branch];
                            return (<td key={branch} className="cell-env" data-env={branch === "main" ? "MAIN" : branch.toUpperCase()}>
                                    <div className="stage-stack">
                                      {renderStage(ui("合并"), b?.merge, renderSegments(b?.prs))}
                                      {renderStage("CI", b?.ci, renderSegments(b?.ciLinks))}
                                      {renderStage(ui("部署"), b?.deploy, renderSegments(b?.deploymentLinks))}
                                    </div>
                                  </td>);
                        })}
                            </tr>))}
                        </tbody>
                      </table>
                    </div>) : (<div className="empty-links-box">
                      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                        <circle cx="12" cy="12" r="10"></circle>
                        <line x1="12" y1="8" x2="12" y2="12"></line>
                        <line x1="12" y1="16" x2="12.01" y2="16"></line>
                      </svg>
                      <span>{ui.rich("尚未关联代码仓库 · 当前仅记录技术目标与方案决策")}</span>
                    </div>)}

                  {(hasDoc || Boolean(f.gameCandidates?.length)) && isDocOpen && (<div className="doc-panel"><FeatureBody id={f.id} body={f.body} hasBody={f.hasBody}/>{f.gameCandidates?.filter(candidate => candidate.status !== 'candidate').map(candidate => <div key={candidate.id} className="ft-adoption-record"><span>{ui.rich("{p0} · {p1} · 候选 {p2}", { p0: gameCandidateLabel(candidate), p1: candidate.status === 'adopted' ? ui("已采用于 {p0}", { p0: candidate.adoptedAt ?? '' }) : ui("已撤销于 {p0}", { p0: candidate.undoneAt ?? '' }), p2: (candidate.commit ?? '').slice(0, 8) })}</span>{candidate.status === 'adopted' && <Button size="sm" variant="ghost" disabled={candidateBlocked(candidate)} onClick={() => void candidateAction(candidate, 'undo')}>{ui.rich("撤销采用")}</Button>}{candidateError(candidate) && <span role="alert">{candidateError(candidate)}</span>}</div>)}</div>)}
                </div>)}
            </article>);
    };
    if (!matches.some(Boolean))
        return <Outlet />;
    return <>{cursor && resource.error && <Button onClick={firstPage}>{ui('返回第一页')}</Button>}<QueryState query={resource}>{() => (<section className="ft-widget expanded">
      <SyncDiagnostics />
      <style>{css}</style>

      {/* Top Navbar */}
      <header className="navbar">
        <div className="navbar-inner">
          <div className="brand-box">
            <BrandIcon icon={metadata.icon}/>
            <span className="brand-title">{metadata.name || ui("功能进展")}</span>
            <span className="brand-count">{ui.rich("{p0} 个功能", { p0: compactActiveCount })}</span>
          </div>

          <div className="navbar-actions">
            <Button size="sm" aria-expanded={creating} onClick={() => setCreating(value => !value)}>{ui.rich("+ 新建需求")}</Button>
            <div className="search-box"><Input {...searchInputProps} placeholder={ui("搜索功能或仓库…")} value={search} aria-label={ui("搜索功能或仓库")} onChange={event => setSearch(event.target.value)} type="search"/><Button aria-label={ui("清空搜索")} type="button" variant="ghost" onClick={() => setSearch("")}>×</Button></div>

            <span className="sync-box" title={ui("后台自动同步，数据变化时更新")}>
              <span className={`dot ${refreshing || data?.status === "syncing" ? "busy" : data?.status === "error" ? "error" : ""}`}/>
              {refreshing ? ui("同步中...") : data?.status === "syncing" ? ui("后台同步中...") : data?.status === "error" ? ui("查询异常") : ui("已就绪")}
            </span>

            <Button size="sm" variant="secondary" disabled={refreshing} onClick={() => void handleRefresh()}>
              {ui.rich("↻ 刷新")}</Button>

            {hasExecutionDesk && <Button size="sm" variant="secondary" onClick={() => void openExecutionDesk()} aria-label={ui("打开执行台总览")}>
              {ui.rich("对应任务 ↗")}</Button>}

            <a href={data?.serverUrl || "http://127.0.0.1:47831"} target="_blank" rel="noopener noreferrer" className="nav-link" aria-label={ui("在新标签页打开独立看板")}>
              {ui.rich("独立页面 ↗")}</a>
          </div>
        </div>
      </header>
      <CreateFeature open={creating} onClose={() => setCreating(false)} onCreated={id => openFeature(id)}/>
      {navigationError && <div className="navigation-error expanded-navigation-error" role="alert">{ui.rich("执行台打开失败：{p0}", { p0: navigationError })}</div>}

      {ledgerIssues.length > 0 && (<div className="alert-box ledger-alert" role="alert">
          <strong>{ui.rich("台账有 {p0} 条记录无法解析，这些记录暂不可操作，其他记录可正常归档 / 恢复。", { p0: ledgerIssues.length })}</strong>
          <ul className="alert-list">
            {ledgerIssues.map((issue) => (<li key={issue.file}>
                <code>{issue.file.split("/").pop() || issue.file}</code> — {issue.error}
              </li>))}
          </ul>
          <span className="alert-hint">{ui.rich("请按每条记录的具体错误修复，修复后自动恢复显示，无需重启。")}</span>
        </div>)}

      {verifyError && <div role="alert">{verifyError.message}</div>}
      {refreshAction.error && <div className="alert-box" role="alert">{refreshAction.error.message}</div>}
      {actionNotices.map(notice => (<div key={notice.id} className="alert-box archive-alert" role="alert">
          <span>{"target" in notice ? ui("候选 {p0}：{p1}", { p0: notice.target, p1: notice.message }) : notice.message}</span>
          <Button className="alert-dismiss" onClick={notice.dismiss} aria-label={ui("关闭提示")} variant="ghost" size="icon">×</Button>
        </div>))}

      {/* Toolbar: Segmented Controls + Collapse */}
      <div className="toolbar-strip">
        <ToggleGroup size="sm" aria-label={ui("筛选功能")} type="single" value={filter} onValueChange={next => {
                if (next !== undefined)
                    setFilter(String(next) as typeof filter);
            }}>
          <ToggleGroupItem value="all">{ui.rich("全部")}</ToggleGroupItem>
          <ToggleGroupItem value="has-links">{ui.rich("有关联项目")}</ToggleGroupItem>
          <ToggleGroupItem value="pending">{ui.rich("进行中")}</ToggleGroupItem>
          <ToggleGroupItem value="merged">{ui.rich("已合并")}</ToggleGroupItem>
          <ToggleGroupItem value="archived">{ui.rich("已归档 ({p0})", { p0: archivedCount })}</ToggleGroupItem>
        </ToggleGroup>

        {displayedFeatures.length > 0 && <Button size="sm" variant="ghost" onClick={() => setAllCollapsed(!allCollapsed)}>
          {allCollapsed ? ui("展开全部") : ui("折叠全部")}
        </Button>}
      </div>

      <Outlet />
      {recordId && <NoteDialog open routeOwned style={{ width: 'min(1000px,calc(100vw - 32px))', maxHeight: 'calc(100dvh - 32px)', overflow: 'auto', border: 0, borderRadius: 'var(--radius-lg,14px)', background: 'var(--background)', color: 'var(--foreground)', padding: 16, boxShadow: 'var(--shadow-popover)' }} label={locationTarget?.title ?? ui('功能详情')} onOpenChange={open => {
                    if (!open)
                        closeFeature();
                }}>
        <Button size="sm" variant="ghost" onClick={closeFeature}>{ui('关闭详情')}</Button>
        {locationTarget ? renderFeature(locationTarget, true) : <p role="status">{locationMissing ? ui('目标功能记录不存在，可能已被删除。') : ui('正在读取功能详情…')}</p>}
      </NoteDialog>}
      {(cursor || data.next) && <nav aria-label={ui('分页')}>
        <Button size="sm" variant="ghost" disabled={!cursor} onClick={previousPage}>{ui('上一页')}</Button>
        <Button size="sm" variant="ghost" disabled={!data.next} onClick={nextPage}>{ui('下一页')}</Button>
      </nav>}
      {/* Main Feature Cards Feed */}
      <div className="feature-feed">
        {displayedFeatures.map(f => renderFeature(f))}


        {displayedFeatures.length === 0 && (<EmptyState align="center" className="empty-feed" title={search.trim() || filter !== "all" ? ui("没有匹配的功能记录") : ui("还没有功能记录")} description={search.trim() || filter !== "all" ? undefined : ui("点“新建需求”，或在对话里让 AI 登记。")}/>)}
      </div>
    </section>)}</QueryState></>;
}

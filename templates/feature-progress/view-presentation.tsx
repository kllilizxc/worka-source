import {useNavigate} from 'react-router';
import {noteHref} from '@realiz3r/worka-runtime';
import {getLocale} from '@realiz3r/worka-runtime';
import { NoteIcon, useNote, useUi, useMutation, useResource } from '@realiz3r/worka-react';
import {ui} from './messages';

export function SyncDiagnostics({compact=false}:{compact?:boolean}) {
  useUi(ui);
  const {actions,useQuery}=useNote<typeof import('./actions')>();
  const resource=useQuery('diagnostics',{}, {prepare:()=>actions.syncSnapshots({onlyIfMissing:true})});
  const entries=Object.entries(resource.data?.ci ?? {}).filter(([,o]:any)=>o.error);
  if(compact) {
    if(entries.length)return <span className="compact-diagnostic" title={ui("展开卡片查看 CI 查询详情")}>{ui.rich("CI 异常 · {p0}", { p0: entries.length })}</span>;
    return resource.data?.syncing ? <span className="compact-diagnostic" role="status">{ui.rich("后台同步中")}</span> : null;
  }
  if(!entries.length)return resource.data?.syncing ? <span role="status">{ui.rich("后台同步中…")}</span> : null;
  return <details style={{padding:'8px 12px',maxHeight:220,overflow:'auto'}}><summary>{ui.rich("CI 查询失败：{p0} 项", { p0: entries.length })}</summary>
    {entries.map(([key,o]:any)=><p key={key}>{ui.rich("{p0} / {p1} · 上次成功：{p2} · 下一次重试：{p3}", { p0: o.stage, p1: o.category || o.error, p2: o.checkedAt ? new Date(o.checkedAt).toLocaleString(getLocale()) : ui("尚无"), p3: o.retryAt ? new Date(o.retryAt).toLocaleString(getLocale()) : ui("待调度") })}</p>)}
  </details>;
}
export function BrandIcon({ icon }: { icon: React.ComponentProps<typeof NoteIcon>["icon"] }) {
  useUi(ui);
  return (<span className="brand-logo" aria-hidden="true">
              <NoteIcon icon={icon} size={13} />
            </span>);
}

export function useFeatureNavigation() {
  const navigate=useNavigate();
  const {host:workbench}=useNote<typeof import('./actions')>();
  const connectedResource=useResource<Array<{nodes:Array<{noteId:string;queries:string[]}>}>>('connectedNodes',{});
  const hasExecutionDesk=Boolean(Array.isArray(connectedResource.data)&&connectedResource.data.some(relation=>Array.isArray(relation?.nodes)&&relation.nodes.some(node=>Array.isArray(node?.queries)&&node.queries.includes('progress'))));
  const navigationAction=useMutation();
  const navigationError=navigationAction.error?.message??'';
  const openExecutionDesk = async () => {
    await navigationAction.run(async () => {
      const connected=await workbench.resources.read<Array<{nodes:Array<{noteId:string;queries:string[]}>}>>({name:'connectedNodes',input:{}});
      if(connected.error)throw new Error(connected.error);
      const desks=[...new Set((connected.data??[]).flatMap(relation=>relation.nodes.filter(node=>node.queries.includes('progress')).map(node=>node.noteId)))];
      if(desks.length!==1)throw new Error(ui("没有唯一的关联执行台，请先检查连线。"));
      await navigate(noteHref(desks[0]!,'/'));
    });
  };

  return {openExecutionDesk,navigationError,hasExecutionDesk};
}

  export const renderBadge = (f: {links?: readonly unknown[]; totalPrs?: number; mergedPrs?: number}) => {
    if (!f.links || f.links.length === 0) {
      return <span className="badge-overall muted">{ui.rich("尚未关联项目")}</span>;
    }
    if ((f.totalPrs ?? 0) > 0 && f.mergedPrs === f.totalPrs) {
      return <span className="badge-overall ok">{ui.rich("✓ 全部合并 ({p0}/{p1})", { p0: f.mergedPrs, p1: f.totalPrs })}</span>;
    }
    if ((f.mergedPrs ?? 0) > 0) {
      return <span className="badge-overall pending">{ui.rich("部分合并 ({p0}/{p1})", { p0: f.mergedPrs, p1: f.totalPrs })}</span>;
    }
    if ((f.totalPrs ?? 0) > 0) {
      return <span className="badge-overall pending">{ui.rich("待合并 ({p0} PR)", { p0: f.totalPrs })}</span>;
    }
    return <span className="badge-overall muted">{ui.rich("未登记 PR")}</span>;
  };


export const css = `
:root {
  --font-sans: -apple-system, BlinkMacSystemFont, "SF Pro Text", "SF Pro Display", "PingFang SC", "Helvetica Neue", "Segoe UI", sans-serif;
  --font-mono: "SF Mono", ui-monospace, Menlo, Monaco, Consolas, monospace;

  --bg-page: var(--card);
  --surface: var(--background);
  --surface-subtle: var(--card);
  --surface-header: var(--background);
  --surface-hover: var(--muted);
  --surface-active: var(--muted);


  --text-primary: var(--foreground);
  --text-secondary: var(--foreground);
  --text-muted: var(--muted-foreground);
  --text-faint: var(--muted-foreground);

  --link: var(--primary);
  --link-hover: var(--primary);

  --tone-ok-fg: var(--success);
  --tone-ok-bg: var(--success-muted);

  --tone-pending-fg: var(--warning);
  --tone-pending-bg: var(--warning-muted);

  --tone-failed-fg: var(--destructive);
  --tone-failed-bg: var(--destructive-muted);

  --tone-muted-fg: var(--foreground);
  --tone-muted-bg: var(--card);


  --radius-sm: 4px;
  --radius-md: 6px;
  --radius-lg: 10px;
  --radius-pill: 9999px;
}

.ft-widget {
  box-sizing: border-box;
  width: 100%;
  font-family: var(--font-sans);
  color: var(--text-primary);
  background-color: var(--bg-page);
  line-height: 1.5;
  -webkit-font-smoothing: antialiased;
}
.ft-widget * { box-sizing: border-box; }
.ft-widget.expanded { min-height: 100dvh; padding: 16px 20px 24px; min-width: 0; overflow-wrap: anywhere; }
.ft-widget .toolbar-strip { flex-wrap: wrap; }
.ft-widget .toolbar-strip > .toggle-button-group { max-width: 100%; overflow-x: auto; }
.ft-widget .empty-feed { padding: 60px 20px; }
.ft-widget .btn-doc-toggle { height: auto; min-height: 0; padding: 0; background: none; color: var(--primary); font-size: var(--ui-text-small); font-weight: 600; }
.ft-widget .navbar-inner { flex-wrap: wrap; height: auto; min-height: 52px; padding: 8px 0; }
.ft-widget .feature-feed, .ft-widget .feature-card, .ft-widget .table-scroll { min-width: 0; max-width: 100%; }
.ft-widget .matrix-table { min-width: 760px; }
a { color: var(--link); text-decoration: none; }
a:hover { color: var(--link-hover); }

/* Compact View */
.ft-widget.compact {
  height: 100%;
  min-height: 0;
  display: flex;
  flex-direction: column;
  padding: 14px 16px 12px;
  background: var(--surface);
  border-radius: var(--radius-md);
}
.navbar-compact {
  display: flex;
  flex: 0 0 auto;
  align-items: center;
  justify-content: space-between;
  gap: 10px 16px;
  flex-wrap: wrap;
  margin-bottom: 14px;
}
.compact-card-list {
  display: flex;
  flex-direction: column;
  gap: 0;
  flex: 0 0 auto;
}
.compact-feature-card-head { display: block; }
.card-header-compact {
  min-width: 0;
  flex: 1;
}
.feature-card-compact {
  min-width: 0;
  border: 0;
  border-radius: var(--radius-md);
  padding: 0;
  background: var(--surface);
  box-shadow: none;
}

/* Expanded Navbar */
.navbar {
  background: var(--surface);
  border: 0;
  position: sticky;
  top: 0;
  z-index: 40;
  margin: 0 0 18px;
}
.navbar-inner {
  max-width: 1360px;
  margin: 0 auto;
  padding: 0 28px;
  height: 52px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
}
.brand-box {
  flex-shrink: 0;
  white-space: nowrap;
  display: flex;
  align-items: center;
  gap: 10px;
}
.brand-logo {
  width: 22px;
  height: 22px;
  flex: 0 0 22px;
  border-radius: 5px;
  background: var(--link);
  color: var(--primary-foreground);
  font-weight: 700;
  font-size: 12px;
  display: flex;
  align-items: center;
  justify-content: center;
  box-shadow: none;
}
.brand-title {
  font-size: 15px;
  font-weight: 650;
  color: var(--text-primary);
  letter-spacing: -0.2px;
}
.brand-count {
  font-size: 12px;
  font-family: var(--font-mono);
  font-weight: 550;
  color: var(--text-muted);
  background: transparent;
  padding: 2px 0;
  border-radius: var(--radius-sm);
  border: 0;
}
.navbar-actions {
  display: flex;
  align-items: center;
  gap: 10px;
}
.card-header-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}
.copy-trigger { min-height: 32px; height: 32px; padding: 0 9px; font-size: 12px; font-weight: 600; gap: 5px; }
.copy-feedback { max-width: 170px; color: var(--tone-ok-fg); font-size: 12px; line-height: 1.35; text-align: right; }
.copy-feedback.is-error { color: var(--tone-failed-fg); }
.search-box {
  position: relative;
  width: 220px;
}
.sync-box {
  font-size: 12px;
  color: var(--text-muted);
  display: flex;
  align-items: center;
  gap: 6px;
}
.dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background-color: var(--tone-ok-fg);
}
.dot.busy {
  background-color: var(--link);
  animation: pulse 1s infinite alternate;
}
.dot.error {
  background-color: var(--tone-failed-fg);
}
@keyframes pulse { from { opacity: 0.3; } to { opacity: 1; } }

.btn-nav {
  background: var(--surface-subtle);
  border: 0;
  color: var(--text-secondary);
  font-size: 12px;
  font-weight: 500;
  height: 32px;
  padding: 0 10px;
  border-radius: var(--radius-sm);
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  transition: all 0.12s ease;
  white-space: nowrap;
}
.btn-nav:hover {
  background: var(--surface-hover);
  color: var(--text-primary);
}

.toolbar-strip {
  max-width: 1360px;
  margin: 0 auto 14px auto;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.feature-feed {
  max-width: 1360px;
  margin: 0 auto;
  display: flex;
  flex-direction: column;
  gap: 36px;
}

/* Light mode needs a recessed canvas and white cards, not near-white on near-white. */
:root[data-theme="light"] .ft-widget.expanded {
  --bg-page: color-mix(in srgb, var(--card) 92%, var(--foreground));
  --surface-subtle: var(--muted);
}
:root[data-theme="light"] .expanded .feature-card {
  --feature-surface: var(--background);
  --feature-inset: var(--muted);
}

/* Dark mode: lower surface contrast and desaturate accents so dense status data stays calm. */
:root[data-theme="dark"] .ft-widget {
  --bg-page: color-mix(in srgb, var(--card) 90%, var(--background) 10%);
  --surface: color-mix(in srgb, var(--background) 86%, var(--card) 14%);
  --surface-subtle: color-mix(in srgb, var(--muted) 70%, var(--card) 30%);
  --surface-hover: color-mix(in srgb, var(--muted) 64%, var(--background) 36%);
  --surface-active: color-mix(in srgb, var(--muted) 52%, var(--background) 48%);
  --text-primary: color-mix(in srgb, var(--foreground) 82%, var(--background) 18%);
  --text-secondary: color-mix(in srgb, var(--foreground) 82%, var(--background) 18%);
  --text-muted: color-mix(in srgb, var(--muted-foreground) 90%, var(--background) 10%);
  --text-faint: color-mix(in srgb, var(--muted-foreground) 88%, var(--background) 12%);
  --link: color-mix(in srgb, var(--primary) 82%, var(--background) 18%);
  --link-hover: color-mix(in srgb, var(--primary) 82%, var(--background) 18%);
  --tone-ok-fg: color-mix(in srgb, var(--success) 78%, var(--background) 22%);
  --tone-ok-bg: color-mix(in srgb, var(--success-muted) 78%, var(--bg-page) 22%);
  --tone-pending-fg: color-mix(in srgb, var(--warning) 78%, var(--background) 22%);
  --tone-pending-bg: color-mix(in srgb, var(--warning-muted) 78%, var(--bg-page) 22%);
  --tone-failed-fg: color-mix(in srgb, var(--destructive) 78%, var(--background) 22%);
  --tone-failed-bg: color-mix(in srgb, var(--destructive-muted) 78%, var(--bg-page) 22%);
  --tone-muted-fg: var(--text-secondary);
  --tone-muted-bg: color-mix(in srgb, var(--surface-subtle) 76%, var(--bg-page) 24%);
}
:root[data-theme="dark"] .ft-widget .feature-card {
  --feature-surface: color-mix(in srgb, var(--surface) 88%, var(--bg-page) 12%);
  --feature-inset: color-mix(in srgb, var(--feature-surface) 85%, var(--bg-page) 15%);
}

/* Feature Card */
.feature-card {
  --feature-surface: color-mix(in srgb, var(--surface) 97%, var(--text-primary));
  --feature-inset: color-mix(in srgb, var(--feature-surface) 96%, var(--text-primary));
  background: var(--feature-surface);
  border: 0;
  border-radius: var(--radius-lg);
  box-shadow: none;
  overflow: hidden;
}
.feature-card:hover {
  box-shadow: none;
}
.card-header {
  padding: 24px 24px 18px;
  background: transparent;
  border: 0;
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
}
.card-header-main { flex: 1; min-width: 0; }
.feature-title-row {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}
.feature-title {
  font-size: 16px;
  font-weight: 650;
  color: var(--text-primary);
  letter-spacing: -0.25px;
  margin: 0;
}
.badge-overall {
  font-size: 12px;
  font-weight: 550;
  padding: 3px 8px;
  border-radius: var(--radius-pill);
  line-height: 1.45;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  border: 0;
}
.badge-overall.ok {
  color: var(--tone-ok-fg);
  background: var(--tone-ok-bg);
}
.badge-overall.pending {
  color: var(--tone-pending-fg);
  background: var(--tone-pending-bg);
}
.badge-overall.muted {
  color: var(--tone-muted-fg);
  background: var(--tone-muted-bg);
}

.feature-summary {
  font-size: 13px;
  color: var(--text-secondary);
  margin-top: 8px;
  line-height: 1.65;
  max-width: 960px;
}
.feature-meta-bar {
  font-size: 12px;
  color: var(--text-muted);
  margin-top: 12px;
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
}
.meta-dot {
  color: var(--text-faint);
  font-size: 12px;
}
.feature-meta-bar b {
  color: var(--text-secondary);
  font-weight: 550;
  margin-right: 4px;
}

/* Matrix Table Grid */
.table-scroll { overflow-x: auto; padding-bottom: 8px; }
.matrix-table {
  width: 100%;
  border-collapse: separate;
  border-spacing: 0;
  table-layout: fixed;
  text-align: left;
}
.matrix-table thead th {
  font-size: 12px;
  font-weight: 600;
  color: var(--text-muted);
  padding: 12px 24px 8px;
  background: transparent;
  border: 0;
  letter-spacing: 0.3px;
}
.matrix-table th.col-project { width: 25%; }
.matrix-table th.col-env {
  width: 25%;
  border: 0;
}
.env-header-badge {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-family: var(--font-mono);
  font-size: 12px;
  font-weight: 650;
  color: var(--text-secondary);
  text-transform: uppercase;
}
.env-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
}
.env-dot.dev { background: var(--link); }
.env-dot.pre { background: var(--tone-pending-fg); }
.env-dot.prod { background: var(--tone-ok-fg); }

.matrix-table tbody tr {
  border: 0;
  transition: background-color 0.12s ease;
}
.matrix-table tbody tr:last-child { border-bottom: none; }
.matrix-table tbody tr:hover { background-color: var(--feature-inset); }
.matrix-table td {
  padding: 20px 24px;
  vertical-align: top;
}
.project-cell {
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.project-name-link {
  font-size: 13px;
  font-weight: 650;
  color: var(--text-primary);
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
.project-name-link svg {
  opacity: 0.5;
  transition: opacity 0.15s;
}
.project-name-link:hover svg { opacity: 1; }
.project-repo-path {
  font-size: 12px;
  color: var(--text-muted);
  font-family: var(--font-mono);
  word-break: break-all;
}
.branch-pills {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  margin-top: 6px;
}
.branch-tag {
  font-size: 12px;
  font-family: var(--font-mono);
  color: var(--text-secondary);
  background: var(--surface-subtle);
  padding: 1px 6px;
  border-radius: var(--radius-sm);
  border: 0;
}
.project-execution-link {
  align-self: flex-start;
  margin-top: 4px;
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--link);
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
}
.project-execution-link:hover {
  color: var(--link-hover);
  text-decoration: underline;
}
.matrix-table td.cell-env {
  border: 0;
}

/* Pipeline Stages — one segmented chip per step
   (status verdict and source links share a single ButtonGroup) */
.stage-stack {
  display: grid;
  grid-template-columns: max-content minmax(0, 1fr);
  align-items: center;
  gap: 6px 8px;
}
.stage-row {
  display: contents;
}
.stage-name {
  white-space: nowrap;
  font-size: 12px;
  color: var(--text-muted);
  font-weight: 550;
}
.stage-chip {
  justify-self: start;
  max-width: 100%;
  display: inline-flex;
  align-items: stretch;
  flex-wrap: wrap;
  gap: 2px;
  white-space: nowrap;
  border: 0;
  border-radius: var(--radius-sm);
  background: var(--surface-subtle);
  overflow: hidden;
  line-height: 1;
  box-shadow: none;
}
.chip-status {
  display: inline-flex;
  align-items: center;
  min-height: 24px;
  padding: 0 6px;
  font-family: var(--font-mono);
  font-size: 12px;
  font-weight: 600;
  color: var(--tone-muted-fg);
  background: var(--surface-subtle);
  border: 0;
  user-select: none;
}
.chip-status.tone-ok { color: var(--tone-ok-fg); background: var(--tone-ok-bg); }
.chip-status.tone-pending { color: var(--tone-pending-fg); background: var(--tone-pending-bg); }
.chip-status.tone-failed { color: var(--tone-failed-fg); background: var(--tone-failed-bg); }
.chip-link {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 24px;
  min-width: 20px;
  padding: 0 5px;
  font-family: var(--font-mono);
  font-size: 12px;
  font-weight: 600;
  color: var(--link);
  text-decoration: none;
  border: 0;
  transition: background 0.12s ease, color 0.12s ease;
}
.chip-link:hover {
  background: var(--surface-hover);
  color: var(--link-hover);
}
.chip-link.tone-ok { color: var(--tone-ok-fg); background: var(--tone-ok-bg); font-weight: 650; }
.chip-link.tone-ok:hover { background: var(--tone-ok-bg); }
.chip-link.tone-failed { color: var(--tone-failed-fg); background: var(--tone-failed-bg); font-weight: 700; }
.chip-link.tone-failed:hover { background: var(--tone-failed-bg); }
.chip-link.tone-pending { color: var(--tone-pending-fg); background: var(--tone-pending-bg); font-weight: 600; }
.chip-link.tone-pending:hover { background: var(--tone-pending-bg); }
.chip-link.tone-muted { color: var(--muted-foreground); background: var(--surface-subtle); font-weight: 500; }
.chip-link.tone-muted:hover { background: var(--surface-active); }
.stage-chip > :last-child {
  border: 0;
}

.empty-links-box {
  padding: 22px 24px;
  background: var(--surface-subtle);
  border: 0;
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;
  color: var(--text-muted);
}
.empty-links-box svg { color: var(--text-faint); }
.doc-panel {
  padding: 18px 22px;
  background: var(--surface-subtle);
  border: 0;
  font-size: 12px;
  color: var(--text-secondary);
  line-height: 1.65;
  white-space: pre-wrap;
  max-height: 400px;
  overflow-y: auto;
}

/* A tapered rule separates summaries: thin at both ends, thicker in the middle. */
.feature-card-compact + .feature-card-compact::before {
  content: "";
  display: block;
  width: 100%;
  height: 2px;
  margin: 7px 0;
  background: var(--text-faint);
  opacity: .22;
  clip-path: polygon(0 50%, 50% 0, 100% 50%, 50% 100%);
}
.compact-feature-title-row {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.compact-feature-title-row .feature-title {
  flex: 1 1 auto;
}
.compact .feature-title {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  line-height: 1.4;
}
.compact-feature-meta {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  margin-top: 5px;
}
.compact-feature-meta .badge-overall {
  flex: 0 0 auto;
  min-height: 24px;
  padding: 0 8px;
  line-height: 1;
  white-space: nowrap;
}
.compact .feature-summary,
.compact-feature-meta .feature-summary {
  flex: 1 1 auto;
  min-width: 0;
  color: var(--text-muted);
  margin-top: 0;
  display: block;
  line-height: 1.4;
  white-space: nowrap;
  text-overflow: ellipsis;
  overflow: hidden;
}
.compact .navbar-actions { width: auto; margin-left: auto; flex-shrink: 0; }
.compact-more { margin-top: 6px; font-size: 12px; line-height: 1.4; color: var(--text-muted); }
.compact-footer {
  display: flex;
  flex: 0 0 auto;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 4px 8px;
  font-size: 12px;
  color: var(--text-faint);
  padding-top: 8px;
  margin-top: auto;
}
.compact-footer a { white-space: nowrap; }
.compact-footer-status {
  display: flex;
  align-items: center;
  flex: 1 0 100%;
  min-width: 0;
  gap: 8px;
  white-space: nowrap;
}
.compact-diagnostic { color: var(--text-muted); }
.compact-ledger-status { color: var(--text-faint); min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.compact-ledger-status.is-warning { color: var(--tone-pending-fg); }
.compact-ledger-status.is-failed { color: var(--tone-failed-fg); }
.compact-footer-actions {
  display: inline-flex;
  align-items: center;
  flex: 0 0 auto;
  gap: 10px;
}
.btn-compact-feature-execution {
  flex: 0 0 auto;
  width: 22px;
  height: 22px;
  margin: 0;
  border: 0;
  padding: 0;
  background: transparent;
  color: var(--text-faint);
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 50%;
}
.btn-compact-feature-execution:hover {
  color: var(--link);
  background: var(--surface-subtle);
}
.navigation-error {
  color: var(--tone-failed-fg);
  overflow-wrap: anywhere;
}
.expanded-navigation-error {
  max-width: 1360px;
  margin: -8px auto 12px;
  font-size: 12px;
}
/* Write-blocked / action-failed notices: same recessed surface as other inline panels. */
.alert-box {
  max-width: 1360px;
  margin: 0 auto 12px;
  padding: 10px 12px;
  border-radius: var(--radius-sm);
  background: var(--tone-failed-bg);
  color: var(--tone-failed-fg);
  font-size: 12px;
  line-height: 1.6;
  overflow-wrap: anywhere;
}
.alert-list {
  margin: 6px 0 0;
  padding-left: 18px;
}
.alert-list code {
  font-family: var(--font-mono);
  font-size: 12px;
}
.alert-hint {
  display: block;
  margin-top: 6px;
  color: var(--text-secondary);
}
.archive-alert {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
}
.badge-auto-archived {
  display: inline-flex;
  align-items: center;
  height: 32px;
  padding: 0 10px;
  border-radius: var(--radius-sm);
  background: var(--surface-subtle);
  color: var(--text-muted);
  font-size: 12px;
  font-weight: 500;
  white-space: nowrap;
}
.refresh-spin.is-spinning { animation: ft-spin 1s linear infinite; }
@keyframes ft-spin { to { transform: rotate(360deg); } }
.ft-widget :is(button, a, input):focus-visible { outline: 2px solid var(--link); outline-offset: 3px; }
.ft-widget button:disabled { cursor: wait; opacity: .55; }
.ft-widget .sync-box { white-space: nowrap; flex-shrink: 0; }
.matrix-table tbody tr:nth-child(even) { background: var(--feature-inset); }
.feature-card .doc-panel, .feature-card .empty-links-box { background: var(--feature-inset); }
.ft-candidates{display:grid;gap:8px;margin-bottom:14px}.ft-candidate,.ft-adoption-record{display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding:9px 11px;border:1px solid var(--muted-foreground);border-radius:8px;font-size:12px}.ft-candidate span:nth-child(2){color:var(--text-muted)}.ft-candidate [role=alert],.ft-adoption-record [role=alert]{color:var(--destructive);width:100%}.ft-adoption-record{margin-top:9px}.ft-adoption-record .btn-nav{margin-left:auto}
.stage-chip { max-width: 100%; }
.chip-link { overflow-wrap: anywhere; white-space: normal; line-height: 1.4; }
.chip-link:hover { text-decoration: underline; }
.expanded .navbar { background: var(--bg-page); }
.expanded .navbar-actions { flex-wrap: wrap; }
.expanded .search-box { flex: 1 1 240px; min-width: 240px; }
/* Fill the card so dark themes have no unpainted strip below the footer. */
.ft-widget.compact { height: 100dvh; }
@media(max-width:680px){
  .ft-widget.expanded{padding:12px 12px 20px}
  .expanded .navbar-inner,.expanded .navbar-actions{gap:10px;flex-wrap:wrap}
  .expanded .navbar-actions{width:100%;min-width:0}
  .expanded .search-box{width:100%;min-width:0;flex:1 1 100%;order:-1}
  .expanded .navbar-actions{gap:8px}
  .expanded .card-header{padding:18px 16px;gap:10px;flex-direction:column;align-items:stretch}
  .expanded .card-header-actions{flex-wrap:wrap;justify-content:flex-start}
  .expanded .copy-feedback{flex:0 1 100%;max-width:100%}
  .expanded .feature-title-row{align-items:flex-start;gap:8px}
  .expanded .table-scroll{overscroll-behavior-x:contain}
  .expanded .btn-nav{white-space:nowrap;flex-shrink:0;min-height:40px}
  .expanded .copy-trigger{min-height:40px;height:auto}
  .expanded :is(.chip-link,.chip-status){min-height:40px}
  .expanded .chip-link{min-width:40px}
  .expanded .stage-chip{flex-wrap:nowrap}
  .expanded .project-name-link{display:inline-flex;align-items:center;min-height:40px}
  .expanded .project-execution-link{min-height:40px}
  /* Stack the DEV/PRE/MAIN matrix: one repository block, one labelled stage group per environment. */
  .ft-widget .matrix-table{min-width:0;table-layout:auto}
  .matrix-table,.matrix-table tbody,.matrix-table tr,.matrix-table td{display:block;width:100%}
  .matrix-table thead{display:none}
  .matrix-table tbody tr,.matrix-table tbody tr:nth-child(even){background:transparent;padding:4px 0 12px}
  .matrix-table tbody tr+tr{box-shadow:0 -1px 0 var(--border)}
  .matrix-table td{padding:10px 16px}
  .matrix-table td.cell-env{width:auto;padding:10px 12px;margin:6px 16px 0;border-radius:10px;background:var(--feature-inset)}
  .matrix-table td.cell-env::before{content:attr(data-env);display:block;margin-bottom:6px;font-family:var(--font-mono);font-size:12px;font-weight:650;color:var(--text-secondary)}
  .expanded .table-scroll{overflow-x:visible;padding-bottom:0}
  .expanded .search-box .search-field__clear-button{width:40px;height:40px;min-width:40px;margin:-10px -8px -10px 0}
}
/* Phone compact card (the desktop card is 380px wide). */
@media(max-width:379px){
  .navbar-compact{flex-wrap:nowrap;gap:10px}
  .compact .brand-box{flex-shrink:1;min-width:0}
  .compact .brand-title{min-width:0;overflow:hidden;text-overflow:ellipsis}
  .compact .brand-count{display:none}
  .compact-footer{gap:4px 12px}
  .compact .btn-compact-feature-execution{width:40px;height:40px;margin:-9px -10px -9px -6px}
  .compact-footer{min-height:40px;padding-top:0}
  .compact-footer :is(a,.link){display:inline-flex;align-items:center;min-height:40px}
}
@media(prefers-reduced-motion:reduce){
  .ft-widget *, .ft-widget *::before { animation:none !important; transition:none !important; }
}
`;

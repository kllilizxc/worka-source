import { useLocation as useRecordLocation } from '@realiz3r/worka-react';
import { useLocation, useMatch, useNavigate, useSearchParams } from 'react-router';
import { isCommandOutcomeError, noteHref, sha256 } from '@realiz3r/worka-runtime';
import { composeQueries, useMutation, useResource, useUi, type QueryStateSource } from '@realiz3r/worka-react';
import { ui } from './messages';
import { Button } from '@/components/ui/button';
import { previewRows as hostRows, repairProposalId, rowState } from './projection';
type PreviewTask = {
    id: string;
    label: string;
    surfaces: string[];
    status: 'pending' | 'running' | 'completed' | 'failed' | 'unknown' | 'skipped';
    error?: string;
};
import type { PreviewProgress } from '@realiz3r/worka-runtime';
import { useEffect, useRef, useState } from 'react';
import { useNote } from '@realiz3r/worka-react';
import type { CandidateSpec } from './model';
type PreviewSummary = {
    title: string;
};
const selectPreviewSummary = (data: PreviewSummary) => ({ title: data.title });
const samePreviewSummary = (a: PreviewSummary, b: PreviewSummary) => a.title === b.title;
export type CandidateSummary = CandidateSpec;
type DisplayCandidate = CandidateSpec | CandidateSummary;
type DisplayStatus = NonNullable<DisplayCandidate['status']>[string];
type DisplayData = {
    title: string;
    candidates: DisplayCandidate[];
    archivedCandidates?: DisplayCandidate[];
};
export const STATUS: Record<string, string> = { get stopFailed() { return ui("停止失败"); }, get checking() { return ui("检查中"); }, get unchecked() { return ui("已启动，未核验"); }, get verificationFailed() { return ui("检查失败"); }, get unverified() { return ui("版本待核验"); }, get blocked() { return ui("依赖阻塞"); }, get stale() { return ui("版本待更新"); }, get declared() { return ui("待启动"); }, get ready() { return ui("可预览"); }, get starting() { return ui("启动中"); }, get stopped() { return ui("已停止"); }, get stopping() { return ui("停止中"); }, get failed() { return ui("启动失败"); }, get unknown() { return ui("需要核对"); }, get disconnected() { return ui("待启动"); } };
export const TONE: Record<string, string> = { checking: 'var(--primary)', unchecked: 'var(--warning)', verificationFailed: 'var(--destructive)', unverified: 'var(--warning)', blocked: 'var(--destructive)', stale: 'var(--warning)', declared: 'var(--warning)', ready: 'var(--success)', starting: 'var(--primary)', stopped: 'var(--muted-foreground)', stopping: 'var(--muted-foreground)', failed: 'var(--destructive)', unknown: 'var(--warning)', disconnected: 'var(--muted-foreground)' };
export const TONE_BG: Record<string, string> = { checking: 'var(--accent)', unchecked: 'var(--warning-muted)', verificationFailed: 'var(--destructive-muted)', unverified: 'var(--warning-muted)', blocked: 'var(--destructive-muted)', stale: 'var(--warning-muted)', declared: 'var(--muted)', ready: 'var(--success-muted)', starting: 'var(--accent)', stopped: 'var(--muted)', stopping: 'var(--muted)', failed: 'var(--destructive-muted)', unknown: 'var(--warning-muted)', disconnected: 'var(--muted)' };
/** Matches the workbench shell so the note does not look like a foreign panel. */
export const FONT = 'var(--font-family, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif)';
export const MONO = 'ui-monospace, SFMono-Regular, Menlo, monospace';
export const DEVICES = [
    { key: 'desktop', label: 'desktop', maxWidth: 'none' },
    { key: 'phone', label: 'phone', maxWidth: '390px' },
    { key: 'pad', label: 'pad', maxWidth: '768px' },
] as const;
type DeviceKey = typeof DEVICES[number]['key'];
type PendingOperation = {
    status: string;
};
type Row = {
    operationId?: string;
    activeOperation?: boolean;
    tasks?: PreviewTask[];
    tasksDeferred?: boolean;
    diagnostics?: {
        stage?: string;
        log?: string;
    };
    logPath?: string;
    startedAt?: number;
    progress?: PreviewProgress;
    surface?: string;
    spec: DisplayCandidate;
    owner: DisplayCandidate;
    name: string;
    group: string;
    groupName: string;
    status: string;
    url: string;
    error?: string;
    live: boolean;
    host?: DisplayStatus;
};
function isOpaqueCandidateHash(value: string | undefined): boolean {
    return Boolean(value && /^(candidate-[0-9a-f]{16,}|todo-assignment:.*)$/i.test(value.trim()));
}
export function cleanCandidateTitle(candidate: Pick<DisplayCandidate, 'key' | 'title' | 'featureId'>): string {
    const raw = candidate.title?.trim();
    if (raw && !isOpaqueCandidateHash(raw))
        return raw.replace(/\s*[（(]适配器[：:].*$/, '').replace(/\s+四端预览$/, '').trim() || raw;
    if (candidate.key && !isOpaqueCandidateHash(candidate.key))
        return candidate.key;
    if (candidate.featureId)
        return candidate.featureId;
    return raw || candidate.key || ui("未关联需求");
}
function surfaceName(name: string, candidate: DisplayCandidate, hasDistinctTitlesInGroup = false): string {
    const commit = candidate.repos?.game?.commit;
    let label = commit && /^[0-9a-f]{40}$/i.test(commit) ? `${name} · ${commit.slice(0, 8)}` : name;
    if (hasDistinctTitlesInGroup) {
        const candTitle = cleanCandidateTitle(candidate);
        if (candTitle && candTitle !== name) {
            const shortTitle = candTitle.length > 16 ? candTitle.slice(0, 15) + '…' : candTitle;
            label = `${label} · ${shortTitle}`;
        }
    }
    return label;
}
/** Rows render the host's status as-is; the view never infers process state. */
export function previewRows(data: DisplayData, pending: Record<string, PendingOperation> = {}): Row[] {
    const rawRows = hostRows(data);
    const groupTitles = new Map<string, Set<string>>();
    const groupPrimaryTitle = new Map<string, string>();
    for (const row of rawRows) {
        const owner = row.candidate;
        const grp = owner.featureId || `${owner.originNoteId ?? ''}:${owner.delegationId || owner.key}`;
        const title = cleanCandidateTitle(owner);
        if (!groupTitles.has(grp))
            groupTitles.set(grp, new Set());
        groupTitles.get(grp)!.add(title);
        if (!groupPrimaryTitle.has(grp))
            groupPrimaryTitle.set(grp, title);
    }
    return rawRows.map(row => {
        const host = row.status;
        const owner = row.candidate;
        const local = pending[owner.key];
        const awaiting = Boolean(local);
        const live = Boolean(host && (host.phase === 'ready' || host.phase === 'verifying' || host.phase === 'failed' && host.failure?.step === 'verify'));
        const known = owner.surfaces?.find(s => s.name === row.surface);
        const group = owner.featureId || `${owner.originNoteId ?? ''}:${owner.delegationId || owner.key}`;
        const groupName = groupPrimaryTitle.get(group) || cleanCandidateTitle(owner);
        const hasDistinctTitles = (groupTitles.get(group)?.size ?? 0) > 1;
        return {
            spec: { ...owner, key: row.surface ? `${owner.key}:${row.surface}` : owner.key }, owner, surface: row.surface || undefined, name: surfaceName(known?.title || row.name, owner, hasDistinctTitles), host,
            group,
            groupName,
            status: awaiting ? local.status : rowState(row), url: row.url ?? '', live,
            tasks: Array.isArray(host?.steps) ? host.steps.map(step => ({ id: step.id, label: step.label, surfaces: [row.surface], status: step.state, error: step.detail })) : undefined,
            tasksDeferred: Boolean(host?.steps && !Array.isArray(host.steps)),
            progress: host?.message ? { stage: host.phase, message: host.message, receivedAt: host.updatedAt, stageStartedAt: host.since } : undefined,
            startedAt: host?.since, error: host?.failure?.message,
            diagnostics: host?.failure ? { stage: host.failure.step, log: typeof host.failure.log === 'string' ? host.failure.log : undefined } : undefined,
            logPath: host?.logDir,
            activeOperation: awaiting || Boolean(host && ['queued', 'preparing', 'starting', 'verifying', 'stopping'].includes(host.phase)),
            operationId: host?.pass,
        };
    });
}
export function canViewPreview(status: string) { return ['ready', 'unchecked', 'verificationFailed'].includes(status); }
export function featureStatus(rows: ReadonlyArray<{ status: string; ownerKey?: string; owner?: { key: string } }>, operations: Record<string, PendingOperation> = {}): string {
    const operation = rows.map(row => operations[row.ownerKey ?? row.owner?.key ?? '']).find(Boolean);
    if (operation)
        return operation.status;
    const statuses = new Set(rows.map(row => row.status));
    return ['starting', 'checking', 'stopping', 'failed', 'verificationFailed', 'ready', 'unchecked', 'stopped']
        .find(status => statuses.has(status)) ?? 'stopped';
}
export type CompactCandidateRow = {
    specKey: string;
    ownerKey: string;
    surface?: string;
    group: string;
    groupName: string;
    status: string;
};
type CompactPage = {
    hasNext: boolean;
    rows: CompactCandidateRow[];
};
function compactCandidateRows(candidates: DisplayCandidate[] | undefined): CompactCandidateRow[] {
    return hostRows({ candidates: candidates ?? [] }).map(row => ({
        specKey: row.surface ? `${row.candidate.key}:${row.surface}` : row.candidate.key,
        ownerKey: row.candidate.key,
        surface: row.surface || undefined,
        group: row.candidate.featureId || `${row.candidate.originNoteId ?? ''}:${row.candidate.delegationId || row.candidate.key}`,
        groupName: row.candidate.title?.replace(/\s*[（(]适配器[：:].*$/, '').replace(/\s+四端预览$/, '') || row.candidate.featureId || ui("未关联需求"),
        status: rowState(row),
    }));
}
const selectCompactPage = (page: { items: DisplayCandidate[]; next?: string }): CompactPage => ({
    hasNext: Boolean(page.next),
    rows: compactCandidateRows(page.items),
});
const sameCompactPage = (a: CompactPage, b: CompactPage) =>
    a.hasNext === b.hasNext
    && a.rows.length === b.rows.length
    && a.rows.every((row, index) => {
        const other = b.rows[index]!;
        return row.specKey === other.specKey
            && row.ownerKey === other.ownerKey
            && row.surface === other.surface
            && row.group === other.group
            && row.groupName === other.groupName
            && row.status === other.status;
    });
export function useCompactPreviewModel() {
    useUi(ui);
    const { actions, useQuery, layout, metadata } = useNote<typeof import('./actions')>();
    const shared = metadata.access?.kind === 'shared';
    const navigate = useNavigate();
    const route = useMatch('/notes/:noteId/candidates/:candidateId');
    const [params] = useSearchParams();
    const activeCandidateKey = route?.params.candidateId;
    const activeSurface = params.get('surface') ?? undefined;
    const startMutation = useMutation(actions.start, { key: input => input.key });
    const operations: Record<string, PendingOperation> = {};
    for (const outcome of startMutation.outcomes)
        if (outcome.pending || outcome.needsVerification)
            operations[outcome.key] = { status: outcome.pending ? 'starting' : 'unknown' };
    const sharedView = useResource<DisplayData>('view', {}, { enabled: shared });
    const root = useQuery('summary', {}, { enabled: !shared, select: selectPreviewSummary, isEqual: samePreviewSummary });
    const candidates = useQuery('candidates', {}, { enabled: !shared, select: selectCompactPage, isEqual: sameCompactPage });
    const query: QueryStateSource<unknown> = shared ? sharedView : composeQueries({ candidates }, { summary: root });
    const baseRows = shared ? compactCandidateRows(sharedView.data?.candidates) : (candidates.data?.rows ?? []);
    const rows = baseRows.map(row => ({ ...row, status: operations[row.ownerKey]?.status ?? row.status }));
    const groups = [...new Set(rows.map(row => row.group))].map(key => ({ key, rows: rows.filter(row => row.group === key) }));
    const hasNext = shared ? false : Boolean(candidates.data?.hasNext);
    const mutationError = startMutation.outcomes
        .filter(outcome => ['error', 'unknown'].includes(startMutation.statusFor(outcome.key)))
        .map(outcome => outcome.readError ?? outcome.error)
        .find(Boolean);
    const error = mutationError ? String(mutationError) : '';
    const openRow = (row: CompactCandidateRow) => {
        const search = new URLSearchParams(params);
        if (row.surface)
            search.set('surface', row.surface);
        else
            search.delete('surface');
        void navigate({ pathname: noteHref(metadata.id, '/candidates/' + encodeURIComponent(row.ownerKey).replace(/~/g, '%7E')), search: search.size ? '?' + search.toString() : '' });
    };
    const startAndOpen = (row: CompactCandidateRow) => {
        void startMutation.mutate({ key: row.ownerKey }).then(result => {
            if (result?.accepted)
                openRow(row);
            return result;
        });
    };
    return { shared, metadata, layout, rows, groups, operations, hasNext, query, queryLoading: query.loading, queryError: query.error, error, activeCandidateKey, activeSurface, openRow, startAndOpen };
}
/** Compact lists show what is running or needs attention before stopped candidates. */
export function compactRank(rows: {
    status: string;
}[]): number {
    if (rows.some(row => ['starting', 'checking', 'stopping'].includes(row.status)))
        return 0;
    if (rows.some(row => canViewPreview(row.status)))
        return 1;
    if (rows.some(row => ['failed'].includes(row.status)))
        return 2;
    return 3;
}
export function featureTitle(value: string): string {
    return value.replace(/\s*[·•]\s*todo-[^\s]+.*$/i, '').replace(/\s+todo-[^\s]+.*$/i, '').trim() || value;
}
export function navigationUrl(value: string, base: string) {
    const url = new URL(value, base);
    if (!['http:', 'https:'].includes(url.protocol))
        throw Error(ui("请输入 http 或 https 地址"));
    return url.href;
}
export const GLYPH = {
    play: 'M8 5.5v13l11-6.5z',
    stop: 'M7 7h10v10H7z',
    reload: 'M20 12a8 8 0 1 1-2.34-5.66M20 4v5h-5',
    external: 'M14 4h6v6M20 4l-9 9M18 14v6H4V6h6',
    link: 'M10.5 13.5a4 4 0 0 0 5.7 0l2.3-2.3a4 4 0 0 0-5.7-5.7l-1 1M13.5 10.5a4 4 0 0 0-5.7 0l-2.3 2.3a4 4 0 0 0 5.7 5.7l1-1',
    close: 'M6 6l12 12M18 6L6 18',
    fullscreen: 'M8 3H3v5M16 3h5v5M3 16v5h5M21 16v5h-5',
    more: 'M5 12h.01M12 12h.01M19 12h.01',
    deviceDesktop: 'M4 5h16v11H4zM8 20h8M12 16v4',
    devicePhone: 'M8 3.5h8v17H8zM11 17.5h2',
    devicePad: 'M5 3.5h14v17H5zM11 17.5h2',
    refresh: 'M20 12a8 8 0 1 1-2.34-5.66M20 4v5h-5',
    warning: 'M12 3.5 21 19H3zM12 9v4.5M12 16.5h.01',
    report: 'M9 4.5h6v3H9zM7.5 6H5.5v14.5h13V6h-2M9 13.5l2 2 4-4.5',
    search: 'M11 4a7 7 0 1 0 4.95 11.95L20 20',
    sparkle: 'M12 3l1.9 4.6L18.5 9.5l-4.6 1.9L12 16l-1.9-4.6L5.5 9.5l4.6-1.9zM19 15l.9 2.1L22 18l-2.1.9L19 21l-.9-2.1L16 18l2.1-.9z',
    archive: 'M3 5h18v4H3zM5 9v10h14V9M9 13h6',
} as const;
export function Glyph({ path, size = 15, filled = false }: {
    path: string;
    size?: number;
    filled?: boolean;
}) {
    useUi(ui);
    return <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" style={{ display: 'block' }} fill={filled ? 'currentColor' : 'none'} stroke={filled ? 'none' : 'currentColor'} strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round">
    <path d={path}/>
  </svg>;
}
export function TransportButton({ path, filled, label, primary, onClick, disabled, loading }: {
    path: string;
    filled?: boolean;
    label: string;
    primary?: boolean;
    onClick: () => void;
    disabled?: boolean;
    loading?: boolean;
}) {
    useUi(ui);
    return <Button variant="ghost" size="sm" type="button" className={`preview-transport-button${primary ? ' preview-transport-primary' : ''}`} aria-label={label} disabled={disabled} onClick={onClick} style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: primary ? 36 : 32, height: primary ? 36 : 32, borderRadius: primary ? 18 : 16, border: 0, background: primary ? 'var(--primary)' : 'var(--card)', color: primary ? 'var(--primary-foreground)' : disabled ? 'var(--muted-foreground)' : 'var(--foreground)', cursor: disabled ? 'default' : 'pointer', padding: 0, fontFamily: 'inherit', flexShrink: 0 }}>
    <span title={label} className={loading ? 'preview-spinner' : undefined}><Glyph path={loading ? GLYPH.reload : path} filled={!loading && filled} size={primary ? 16 : 14}/></span>
  </Button>;
}
export function DeviceSwitcher({ device, onClick }: {
    device: DeviceKey;
    onClick: () => void;
}) {
    useUi(ui);
    const current = DEVICES.find(item => item.key === device) ?? DEVICES[0];
    const next = DEVICES[(DEVICES.findIndex(item => item.key === current.key) + 1) % DEVICES.length];
    const icon = current.key === 'desktop' ? GLYPH.deviceDesktop : current.key === 'phone' ? GLYPH.devicePhone : GLYPH.devicePad;
    const label = ui("切换设备：当前 {p0}，点击切换到 {p1}", { p0: current.label, p1: next.label });
    return <Button variant="ghost" size="sm" type="button" className="preview-transport-button preview-device-switcher" aria-label={label} onClick={onClick} style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 32, height: 32, border: 0, borderRadius: 16, background: 'var(--card)', color: 'var(--foreground)', cursor: 'pointer', padding: 0, fontFamily: 'inherit', flexShrink: 0 }}>
    <Glyph path={icon} size={14}/>
  </Button>;
}
export function PreviewLoading({ progress, status, startedAt, tasks, tasksDeferred }: {
    progress?: PreviewProgress;
    status: string;
    startedAt?: number;
    tasks?: PreviewTask[];
    tasksDeferred?: boolean;
}) {
    useUi(ui);
    const total = tasks?.length ?? 0;
    const completed = tasks?.filter(t => t.status === 'completed').length ?? 0;
    const [mountedAt] = useState(Date.now());
    const [now, setNow] = useState(Date.now());
    useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(timer); }, []);
    const elapsed = Math.max(0, Math.floor((now - (startedAt ?? mountedAt)) / 1000));
    const silent = progress ? Math.max(0, Math.floor((now - progress.receivedAt) / 1000)) : 0;
    return <div role="status" className="preview-loading" style={{ display: 'grid', justifyItems: 'center', gap: 10, maxWidth: 440, color: 'var(--foreground)', textAlign: 'center' }}>
    <strong className="preview-loading-title" style={{ fontSize: 13, fontWeight: 500 }}>{progress?.message || ui("{p0}，请稍候…", { p0: STATUS[status] })}</strong>
    <span className="preview-loading-meta" aria-hidden="true" style={{ fontSize: 12 }}>{ui.rich("总耗时 {p0} 秒", { p0: elapsed })}</span>
    {total > 0 ? <>
      <div className="preview-progress-track" role="progressbar" aria-label={ui("预览总进度")} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.floor(completed / total * 100)} style={{ width: 260, maxWidth: '100%', height: 8, borderRadius: 4, overflow: 'hidden', background: 'var(--border)' }}>
        <div className="preview-progress-value" style={{ height: '100%', width: `${completed / total * 100}%`, background: 'var(--primary)', transition: 'width .3s ease' }}/>
      </div>
      <span className="preview-loading-meta" aria-hidden="true" style={{ fontSize: 12 }}>{ui.rich("总进度 {p0}/{p1} · {p2}%", { p0: completed, p1: total, p2: Math.floor(completed / total * 100) })}</span>
    </> : <span className="preview-loading-meta" aria-hidden="true" style={{ fontSize: 12 }}>{tasksDeferred ? ui("启动中…") : ui.rich("未提供总进度")}</span>}
    {silent >= 30 && <span className="preview-loading-warning" style={{ fontSize: 12, color: 'var(--warning)' }}>{ui.rich("暂时没有新进度；仍在等待结果。")}</span>}
  </div>;
}
export function failureMessage(row: Row, error: string) {
    const reason = error || (row.diagnostics?.log?.includes('stderr:') ? row.diagnostics.log.split('stderr:').at(-1)!.trim() : undefined) || row.error || '';
    const detail = reason.replace(/^Error:\s*/i, '').trim().slice(0, 400);
    if (/ERR_PNPM_FETCH_401|E401|\b401\b.*(?:npm|registry|fetch|GET\s+https?:)/i.test(reason))
        return { title: ui("依赖包源认证失败（401）"), description: ui("包源返回 401 未授权，请让 AI 检查包源凭据与启动环境后重新启动。"), reason: detail };
    if (/ERR_PNPM_OUTDATED_LOCKFILE|ERR_PNPM_LOCKFILE|frozen-lockfile|锁文件与 package\.json 不一致/i.test(reason))
        return { title: ui("依赖锁文件不一致"), description: ui("候选仓库的锁文件与 package.json 不一致，请让 AI 对齐锁文件或安装配置。"), reason: detail };
    if (/版本|revision/i.test(reason))
        return { title: ui("候选版本需要核对"), description: ui("当前运行版本与候选要求不一致，请核对后重新启动。"), reason: detail };
    return { title: ui("预览暂时无法启动"), description: ui("具体原因见下方；可重新启动当前端，或让 AI 在右侧对话直接修复。"), reason: detail };
}
export function isAmbiguousReceiptError(cause: unknown): boolean {
    return isCommandOutcomeError(cause) && cause.status === 'ambiguous';
}
/** Structured handoff keeps arbitrary candidate/surface names unambiguous. */
export function previewFocus(key: string, surface?: string) { return 'preview:' + encodeURIComponent(JSON.stringify([key, surface ?? null])); }
function parsePreviewFocus(focus: string | undefined): {
    key: string;
    surface?: string;
    structured: boolean;
} {
    if (focus?.startsWith('preview:'))
        try {
            const value: unknown = JSON.parse(decodeURIComponent(focus.slice(8)));
            if (Array.isArray(value) && value.length === 2 && typeof value[0] === 'string' && (value[1] === null || typeof value[1] === 'string'))
                return { key: value[0], surface: value[1] ?? undefined, structured: true };
        }
        catch { }
    return { key: focus ?? '', structured: false };
}
export function previewEmbedKey(specKey: string, access: string) {
    const key = `${specKey}:${access}`;
    return key.length <= 160 ? key : `embed:${sha256(key)}`;
}
export function usePreviewModel() {
    useUi(ui);
    const { config, actions, useQuery, usePagedQuery, host: workbench, mode, layout, metadata } = useNote<typeof import('./actions')>();
    const shared = metadata.access?.kind === 'shared';
    const navigate = useNavigate();
    const location = useLocation();
    const [params, setParams] = useSearchParams();
    const route = useMatch('/notes/:noteId/candidates/:candidateId');
    const showArchive = params.get('archived') === '1';
    const setShowArchive = (value: boolean) => setParams(previous => { const next = new URLSearchParams(previous); if (value)
        next.set('archived', '1');
    else
        next.delete('archived'); return next; }, { replace: true });
    const reportOpen = params.get('tab') === 'logs';
    const setReportOpen = (value: boolean) => setParams(previous => { const next = new URLSearchParams(previous); if (value)
        next.set('tab', 'logs');
    else
        next.delete('tab'); return next; });
    const startMutation = useMutation(actions.start, { key: input => input.key });
    const stopMutation = useMutation(actions.stop, { key: input => input.key });
    // Command admission belongs to the SDK; process progress belongs to the provider.
    const operations: Record<string, PendingOperation> = {};
    for (const [mutation, status] of [[startMutation, 'starting'], [stopMutation, 'stopping']] as const)
        for (const outcome of mutation.outcomes)
            if (outcome.pending || outcome.needsVerification)
                operations[outcome.key] = { status: outcome.pending ? status : 'unknown' };
    const sharedView = useResource<DisplayData>('view', {}, { enabled: shared });
    const root = useQuery('summary', {}, { enabled: !shared, select: selectPreviewSummary, isEqual: samePreviewSummary });
    const page = usePagedQuery('candidates', {}, { enabled: !shared });
    const archivePage = usePagedQuery('archivedCandidates', {}, { enabled: !shared && mode === 'expanded' && showArchive });
    const [handledFocus, setHandledFocus] = useState<string>();
    const { recordId: recordFocus, requestId: focusRequestId } = useRecordLocation();
    const routeId = route?.params.candidateId;
    const handledRecordFocus = useRef<string | undefined>(undefined);
    const recordFocusToken = recordFocus ? JSON.stringify([recordFocus, focusRequestId]) : undefined;
    const unhandledRecordFocus = Boolean(recordFocusToken) && handledRecordFocus.current !== recordFocusToken;
    const focus = unhandledRecordFocus ? recordFocus : routeId ? previewFocus(routeId, params.get('surface') ?? undefined) : undefined;
    const focusToken = focus ? JSON.stringify([unhandledRecordFocus ? focusRequestId : location.key, focus]) : undefined;
    const pendingFocus = mode === 'expanded' && Boolean(focusToken) && (Boolean(routeId) || handledFocus !== focusToken);
    const targetFocus = parsePreviewFocus(focus);
    const visibleCandidates = shared ? sharedView.data?.candidates : page.data?.items;
    const knownFocusCandidate = visibleCandidates?.find(candidate => candidate.key === targetFocus.key)
        ?? (!targetFocus.structured ? visibleCandidates?.find(candidate => previewRows({ title: '', candidates: [candidate] }).some(row => row.spec.key === focus)) : undefined);
    // Keep the already subscribed bounded fallback while a candidate:surface
    // jump becomes its canonical URL. Do not tear it down and reread the same ID.
    const fallbackRouteKey = useRef<string | undefined>(undefined);
    const retainedFallback = Boolean(routeId) && routeId === fallbackRouteKey.current && targetFocus.key === routeId;
    const focusLookup = mode === 'expanded' && !shared && Boolean(focus) && !knownFocusCandidate && !retainedFallback;
    const focusDetail = useQuery('candidateDetail', { key: targetFocus.key }, { enabled: focusLookup });
    // Record links use candidate:surface. Exact candidate keys take precedence;
    // after an explicit miss, make at most one bounded suffix lookup.
    const fallbackFocusKey = retainedFallback ? routeId : !targetFocus.structured && targetFocus.key.includes(':') ? targetFocus.key.slice(0, targetFocus.key.lastIndexOf(':')) : undefined;
    const fallbackLookup = mode === 'expanded' && !shared && Boolean(focus) && !knownFocusCandidate && Boolean(fallbackFocusKey) && (retainedFallback || focusLookup && focusDetail.data === null);
    const fallbackDetail = useQuery('candidateDetail', { key: fallbackFocusKey ?? '' }, { enabled: fallbackLookup });
    if (fallbackLookup && fallbackDetail.data?.key === fallbackFocusKey)
        fallbackRouteKey.current = fallbackFocusKey;
    const focusedCandidate = knownFocusCandidate ?? (focusLookup ? focusDetail.data : undefined) ?? (fallbackLookup ? fallbackDetail.data : undefined);
    const focusedRows = focusedCandidate ? previewRows({ title: '', candidates: [focusedCandidate] }, operations) : [];
    const focusedRow = targetFocus.structured ? focusedRows.find(row => targetFocus.surface === undefined || row.surface === targetFocus.surface)
        : focusedRows.find(row => row.spec.key === focus) ?? focusedRows.find(row => row.owner.key === focus);
    const focusLoading = pendingFocus && (focusLookup && focusDetail.loading || fallbackLookup && fallbackDetail.loading);
    const focusError = pendingFocus ? ((focusLookup ? focusDetail.error : undefined) ?? (fallbackLookup ? fallbackDetail.error : undefined)) : undefined;
    const focusMissing = pendingFocus && !focusLoading && !focusError && !focusedRow;
    const data: DisplayData = shared ? (sharedView.data ?? { title: metadata.name, candidates: [] }) : {
        title: root.data?.title ?? metadata.name, candidates: page.data?.items ?? [], archivedCandidates: archivePage.data?.items,
    };
    // A title or archive read must not hide an already usable candidate page.
    const query: QueryStateSource<unknown> = shared ? sharedView : composeQueries({ candidates: page }, { summary: root, ...(mode === 'expanded' && showArchive ? { archive: archivePage } : {}), ...(focusLookup ? { focus: focusDetail } : {}), ...(fallbackLookup ? { fallback: fallbackDetail } : {}) });
    const queryLoading = query.loading;
    const queryError = query.error;
    const refreshState = async () => { await query.refresh?.(); };
    const stage = useRef<HTMLDivElement>(null);
    const [collapsed, setCollapsed] = useState<string[]>([]);
    const [menu, setMenu] = useState(false);
    const [showAddress, setShowAddress] = useState(false);
    const [urls, setUrls] = useState<Record<string, string>>({});
    const [draft, setDraft] = useState('');
    const [fullscreen, setFullscreen] = useState(false);
    const device: DeviceKey = params.get('device') === 'phone' ? 'phone' : params.get('device') === 'pad' ? 'pad' : 'desktop';
    const setDevice = (update: DeviceKey | ((previous: DeviceKey) => DeviceKey)) => { const value = typeof update === 'function' ? update(device) : update; setParams(previous => { const next = new URLSearchParams(previous); if (value === 'desktop')
        next.delete('device');
    else
        next.set('device', value); return next; }, { replace: true }); };
    useEffect(() => {
        if (mode !== 'expanded')
            return;
        const change = () => setFullscreen(document.fullscreenElement === stage.current);
        document.addEventListener('fullscreenchange', change);
        return () => document.removeEventListener('fullscreenchange', change);
    }, [mode]);
    const action = useMutation();
    const verifyMutation = useMutation(actions.verify, { key: input => input.key });
    const checkMutation = useMutation(actions.check, { key: input => input.key });
    const lanMutation = useMutation(actions.lan, { key: input => JSON.stringify([input.key, input.surface]) });
    const lanPending = useRef(false);
    const [lanCopying, setLanCopying] = useState(false);
    const repairPending = useRef(false);
    const [repairSending, setRepairSending] = useState(false);
    const [repairAttempts, setRepairAttempts] = useState<Record<string, number>>({});
    const [repairSentPass, setRepairSentPass] = useState<Record<string, string>>({});
    const archiveMutation = useMutation(actions.archive, { key: input => input.key });
    const restoreMutation = useMutation(actions.restore, { key: input => input.key });
    const forgetMutation = useMutation(actions.forget, { key: input => input.key });
    const mutations = { start: startMutation, verify: verifyMutation, stop: stopMutation, check: checkMutation, archive: archiveMutation, restore: restoreMutation, forget: forgetMutation };
    const [notice, setNotice] = useState('');
    const setError = (value: string) => { action.clearError(); Object.values(mutations).forEach(mutation => { if (mutation.status === 'error' || mutation.status === 'unknown')
        mutation.reset(); }); setNotice(value); };
    const [activeKey, updateActiveKey] = useState<string | undefined>(undefined);
    const setActiveKey = (key: string | undefined) => {
        if (recordFocusToken)
            handledRecordFocus.current = recordFocusToken;
        setHandledFocus(focusToken);
        updateActiveKey(key);
        const row = key ? (selectableRows.find(value => value.spec.key === key) ?? openedRows[key]) : undefined;
        if (mode === 'expanded' && (!row || routeId !== row.owner.key || (params.has('surface') ? params.get('surface') !== row.surface : current?.spec.key !== key) || unhandledRecordFocus)) {
            const next = new URLSearchParams(params);
            if (row?.surface)
                next.set('surface', row.surface);
            else
                next.delete('surface');
            const pathname = noteHref(metadata.id, row ? '/candidates/' + encodeURIComponent(row.owner.key).replace(/~/g, '%7E') : '/');
            const search = next.size ? '?' + next.toString() : '';
            if (pathname !== location.pathname || search !== location.search)
                void navigate({ pathname, search });
        }
        if (key)
            setOpenedRows(value => {
                if (!value[key])
                    return value;
                const entries = Object.entries(value);
                if (entries.at(-1)?.[0] === key)
                    return value;
                const next = { ...value };
                delete next[key];
                return { ...next, [key]: value[key] };
            });
    };
    const dismissFocus = () => setActiveKey(undefined);
    // Keep the current page and the most recently used alternative across tab switches
    // and note switches; opening a third evicts the oldest ManagedEmbed and its lease.
    const MAX_OPENED_PREVIEWS = 2;
    const [openedRows, setOpenedRows] = useState<Record<string, Row>>({});
    const loaded = Object.keys(openedRows);
    const pendingAttach = useRef(new Set<string>());
    const [reload, setReload] = useState<Record<string, number>>({});
    const [confirmForget, setConfirmForget] = useState<string | null>(null);
    const run = (fn: () => Promise<unknown>) => { setNotice(''); void action.run(fn); };
    const archived = (data.archivedCandidates ?? []).filter(spec => !(data.candidates ?? []).some(active => active.key === spec.key));
    const rows = previewRows(data, operations);
    const selectableRows = [...rows, ...focusedRows.filter(row => !rows.some(visible => visible.spec.key === row.spec.key))];
    const selectedRow = activeKey ? (selectableRows.find(row => row.spec.key === activeKey) ?? openedRows[activeKey]) : rows[0];
    const current = mode === 'expanded' && pendingFocus ? focusedRow : selectedRow;
    const mutationError = Object.values(mutations).flatMap(mutation => mutation.outcomes.filter(outcome => outcome.input.key === current?.owner.key && ['error', 'unknown'].includes(mutation.statusFor(outcome.key))))
        .map(outcome => outcome.readError ?? outcome.error).find(Boolean);
    const error = notice || (action.error || mutationError || lanMutation.error ? String(action.error ?? mutationError ?? lanMutation.error) : '');
    const embedRows = loaded.map(key => selectableRows.find(row => row.spec.key === key) ?? openedRows[key]).filter((row): row is Row => Boolean(row));
    const currentIsCandidate = Boolean(current && selectableRows.some(row => row.owner.key === current.owner.key));
    const [resolvedUrls, setResolvedUrls] = useState<Record<string, string>>({});
    const [accessErrors, setAccessErrors] = useState<Record<string, string>>({});
    const accessKey = (row: Row) => JSON.stringify([urls[row.spec.key] ?? row.url, row.host?.pass, reload[row.spec.key] ?? 0]);
    const requestedUrls = JSON.stringify(!shared && mode === 'expanded' && current ? [current].filter(row => canViewPreview(row.status)).map(row => ({ url: urls[row.spec.key] ?? row.url, key: accessKey(row) })) : []);
    useEffect(() => {
        let cancelled = false;
        const requested = JSON.parse(requestedUrls) as Array<{
            url: string;
            key: string;
        }>;
        const wanted = new Set(requested.map(item => item.key));
        setResolvedUrls(value => Object.fromEntries(Object.entries(value).filter(([key]) => wanted.has(key))));
        setAccessErrors({});
        for (const { url, key } of requested.filter(item => item.url)) {
            void workbench.resolvePreviewUrl(url).then(href => { if (!cancelled)
                setResolvedUrls(value => ({ ...value, [key]: href })); }, error => { if (!cancelled)
                setAccessErrors(value => ({ ...value, [key]: String(error) })); });
        }
        return () => { cancelled = true; };
    }, [workbench, requestedUrls]);
    const selectedAccess = current ? accessKey(current) : '';
    const currentUrl = shared ? (metadata.access?.previews ? current?.url ?? '' : '') : resolvedUrls[selectedAccess] ?? '';
    const accessError = accessErrors[selectedAccess];
    const activeDevice = DEVICES.find(item => item.key === device) ?? DEVICES[0];
    const cycleDevice = () => setDevice(currentDevice => DEVICES[(DEVICES.findIndex(item => item.key === currentDevice) + 1) % DEVICES.length].key);
    useEffect(() => setDraft(currentUrl), [current?.spec.key, currentUrl]);
    const groups = [...new Set(rows.map(row => row.group))].map(key => ({ key, rows: rows.filter(row => row.group === key) }));
    const availableFeatures = groups.filter(group => group.rows.some(row => canViewPreview(row.status))).length;
    const effectiveStatus = current?.status ?? '';
    const label = (spec: DisplayCandidate) => spec.title || spec.key;
    const attach = (key: string) => {
        if (mode === 'compact') {
            const row = rows.find(value => value.spec.key === key);
            const search = new URLSearchParams(params);
            if (row?.surface)
                search.set('surface', row.surface);
            else
                search.delete('surface');
            void navigate({ pathname: noteHref(metadata.id, '/candidates/' + encodeURIComponent(row?.owner.key ?? key).replace(/~/g, '%7E')), search: search.size ? '?' + search.toString() : '' });
            return;
        }
        setActiveKey(key);
        if (shared)
            return;
        const row = selectableRows.find(value => value.spec.key === key) ?? openedRows[key];
        if (!row)
            return;
        if (!canViewPreview(row.status)) {
            pendingAttach.current.clear();
            pendingAttach.current.add(key);
            return;
        }
        pendingAttach.current.delete(key);
        setError('');
        setOpenedRows(value => {
            const entries = Object.entries(value);
            if (entries.length <= MAX_OPENED_PREVIEWS && entries.at(-1)?.[0] === key && value[key] === row)
                return value;
            return Object.fromEntries([...entries.filter(([id]) => id !== key), [key, row]].slice(-MAX_OPENED_PREVIEWS));
        });
    };
    const closePreview = (key: string) => { pendingAttach.current.delete(key); setOpenedRows(value => { const next = { ...value }; delete next[key]; return next; }); };
    useEffect(() => { if (pendingFocus && focusedRow)
        attach(focusedRow.spec.key); }, [focusToken, mode, pendingFocus, focusedRow?.spec.key, focusDetail.data, fallbackDetail.data, page.data]);
    useEffect(() => { for (const key of pendingAttach.current) {
        if (selectableRows.some(row => row.spec.key === key && canViewPreview(row.status)))
            attach(key);
    } }, [page.data, focusDetail.data, fallbackDetail.data]);
    const reloadFrame = (key: string) => { const row = selectableRows.find(value => value.spec.key === key); if (row)
        setOpenedRows(value => value[key] ? { ...value, [key]: row } : value); setReload(state => ({ ...state, [key]: (state[key] ?? 0) + 1 })); };
    /** Not-ready play starts the process and remembers the frame, so it appears once ready. */
    const startAndAttach = (key: string) => {
        const row = selectableRows.find(item => item.spec.key === key);
        if (!row)
            return;
        setNotice('');
        void startMutation.mutate({ key: row.owner.key }).then(result => {
            if (result?.accepted)
                attach(key);
            return result;
        });
    };
    const startGroupAndAttach = (rows: Row[], selected: Row) => {
        const keys = new Set(rows.map(row => row.owner.key));
        keys.delete(selected.owner.key);
        keys.add(selected.owner.key);
        setNotice('');
        for (const key of keys)
            void startMutation.mutate({ key }).then(result => {
                if (result?.accepted && selected.owner.key === key)
                    attach(selected.spec.key);
                return result;
            });
    };
    const openDelegation = (spec: DisplayCandidate) => { if (spec.originNoteId && spec.delegationId)
        void navigate(noteHref(spec.originNoteId, '/tasks/' + encodeURIComponent(spec.delegationId).replace(/~/g, '%7E'))); };
    const attachedHere = Boolean(current && loaded.includes(current.spec.key) && canViewPreview(current.status));
    const copyLanAddress = async () => {
        if (lanPending.current || !current?.surface || current.host?.phase !== 'ready')
            return;
        lanPending.current = true;
        setLanCopying(true);
        setNotice('');
        action.clearError();
        try {
            const result = await lanMutation.mutate({ key: current.owner.key, surface: current.surface });
            if (result)
                await action.run(async () => { await workbench.copyText(result.url); setNotice(ui('局域网地址已复制')); });
        }
        finally {
            lanPending.current = false;
            setLanCopying(false);
        }
    };
    const previewTarget = (row: Row) => urls[row.spec.key] ?? row.url;
    const repairTargetKey = (row: Row) => `${row.owner.key}:${row.surface ?? ''}`;
    const hasSentRepair = (row: Row) => repairSentPass[repairTargetKey(row)] === (row.host?.pass ?? '__none__');
    const requestAiRepair = async (row: Row) => {
        if (repairPending.current)
            return;
        const targetKey = repairTargetKey(row);
        const attempt = String(repairAttempts[targetKey] ?? 0);
        const requestId = repairProposalId(metadata.id, row.owner.key, row.surface, row.host?.pass, attempt, sha256);
        repairPending.current = true;
        setRepairSending(true);
        setNotice('');
        action.clearError();
        try {
            const result = await workbench.requestFromNote('repairRequest', {
                key: row.owner.key,
                ...(row.surface ? { surface: row.surface } : {}),
                attempt,
            }, requestId);
            setRepairSentPass(prev => ({ ...prev, [targetKey]: row.host?.pass ?? '__none__' }));
            setRepairAttempts(prev => ({ ...prev, [targetKey]: (prev[targetKey] ?? 0) + 1 }));
            setNotice(ui('已发送到右侧对话，正在排查修复…'));
            if (result?.sessionId)
                await workbench.openSession(result.sessionId).catch(() => undefined);
        }
        catch (cause) {
            setNotice(cause instanceof Error ? cause.message : String(cause));
        }
        finally {
            repairPending.current = false;
            setRepairSending(false);
        }
    };
    return { reportOpen, setReportOpen, copyLanAddress, lanCopying, requestAiRepair, repairSending, hasSentRepair, mutations, focusPending: pendingFocus, focusLoading, focusError, focusMissing, dismissFocus, previewTarget, query, queryLoading, queryError, page, archivePage, embedRows, closePreview, shared, config, refreshState, mode, data, actions, workbench, stage, operations, collapsed, setCollapsed, menu, setMenu, showAddress, setShowAddress, showArchive, setShowArchive, setUrls, draft, setDraft, fullscreen, device, error, setError, setActiveKey, loaded, reload, confirmForget, setConfirmForget, run, archived, rows, current, currentIsCandidate, resolvedUrls, accessKey, currentUrl, accessError, activeDevice, cycleDevice, groups, availableFeatures, effectiveStatus, label, attach, reloadFrame, startAndAttach, startGroupAndAttach, openDelegation, attachedHere, layout, metadata };
}
export type PreviewModel = ReturnType<typeof usePreviewModel>;

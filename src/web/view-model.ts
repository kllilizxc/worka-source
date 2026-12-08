import { parseWeeklyTime } from '../core/timezone';
import { uiLocale } from './ui-copy';
import { ui } from './ui-copy';
import { isNotePalette } from '@dsh-workbench/runtime/internal';
import { notificationKind, plainSummary } from '../notification-semantics';
import { briefReply } from '../reply-fold';
import { fixedExpandedHeight, DEFAULT_EXPANDED_WIDTH } from "../widget-layout";
import {
  WorkbenchApiError,
  type CanvasGroup,
  type SkillConnectionSummary,
  type JsonValue,
  type NoteSummary,
  type NotificationSummary,
  type NotificationTarget,
  type RunSummary,
  type ScheduleSummary,
  type SessionSummary,
  type SessionInteraction,
  type WorkbenchSnapshot,
} from './api';
import { externalHref } from './external-link';
import type { SessionTaskUnblock } from '../session-notification-policy';

const notificationOwner = (value: unknown) => value === 'self' || value === 'home' || value === 'none' ? value : undefined;
const boundedIdentity = (value: unknown) => typeof value === 'string' && value.length > 0 && value.length <= 1024 ? value : undefined;
function normalizeHomeUnblock(value: unknown, sessionId: string): SessionTaskUnblock | undefined {
  if (!isRecord(value) || value.sessionId !== sessionId || !boundedIdentity(value.sourceNoteId) || !boundedIdentity(value.itemId)
    || !boundedIdentity(value.requestId) || !isRecord(value.target) || !boundedIdentity(value.target.noteId)
    || ![value.title, value.label, value.request].every(item => typeof item === 'string' && item.length > 0 && item.length <= 1048576)) return;
  return { sourceNoteId: value.sourceNoteId as string, itemId: value.itemId as string, sessionId, requestId: value.requestId as string,
    title: value.title as string, label: value.label as string, request: value.request as string, target: { noteId: value.target.noteId as string },
    ...(typeof value.updatedAt === 'number' && Number.isFinite(value.updatedAt) && value.updatedAt >= 0 ? { updatedAt: value.updatedAt } : {}) };
}

export function cleanSessionTitle(raw?: string): string {
  return (raw ?? '').replace(/\*\*([^*]+)\*\*/g, '$1').replace(/`([^`]+)`/g, '$1').trim();
}

export function cleanSessionPreview(raw?: string): string {
  const stripped = (raw ?? '')
    .replace(/\[(?:\d+\s+images?|image)\]\s*/gi, ' ')
    .trim();
  if (!stripped || stripped === 'needs-input') return stripped;
  return plainSummary(stripped);
}

export function normalizeSession(value: unknown): SessionSummary {
  const item = isRecord(value) ? value : {};
  const id = asString(item.id, asString(item.sessionId));
  return {
    id,
    ...(notificationOwner(item.notificationOwner) ? { notificationOwner: notificationOwner(item.notificationOwner) } : {}),
    ...(boundedIdentity(item.homeAttentionSessionId) ? { homeAttentionSessionId: boundedIdentity(item.homeAttentionSessionId) } : {}),
    ...(typeof item.homeAttentionPending === 'boolean' ? { homeAttentionPending: item.homeAttentionPending } : {}),
    ...(typeof item.homeAttentionNativePending === 'boolean' ? { homeAttentionNativePending: item.homeAttentionNativePending } : {}),
    ...(typeof item.homeAttentionNativeLinkOnly === 'boolean' ? { homeAttentionNativeLinkOnly: item.homeAttentionNativeLinkOnly } : {}),
    ...(Array.isArray(item.homeUnblocks) ? { homeUnblocks: item.homeUnblocks.slice(0, 10000).flatMap(value => { const fact = normalizeHomeUnblock(value, id); return fact ? [fact] : []; }) } : {}),
    modelSwitch: isRecord(item.modelSwitch) ? item.modelSwitch as SessionSummary['modelSwitch'] : undefined,
    ...(boundedIdentity(item.conversationId) ? { conversationId: boundedIdentity(item.conversationId) } : {}),
    ...(boundedIdentity(item.continuedFromSessionId) ? { continuedFromSessionId: boundedIdentity(item.continuedFromSessionId) } : {}),
    ...(boundedIdentity(item.continuedToSessionId) ? { continuedToSessionId: boundedIdentity(item.continuedToSessionId) } : {}),
    ...(boundedIdentity(item.skillConnectionId) ? { skillConnectionId: boundedIdentity(item.skillConnectionId) } : {}),
    paletteId: isNotePalette(item.paletteId) ? item.paletteId : undefined,
    desktopId: asString(item.desktopId) || undefined,
    desktopConversation: item.desktopConversation === true,
    title: cleanSessionTitle(asString(item.title, asString(item.name))) || undefined,
    previousTitles: Array.isArray(item.previousTitles) ? item.previousTitles.filter((title): title is string => typeof title === 'string') : undefined,
    preview: cleanSessionPreview(asString(item.preview, asString(item.summary))) || undefined,
    noteId: asString(item.noteId) || undefined,
    parentId: asString(item.parentId) || undefined,
    mode: item.mode === "continuable" || item.mode === "one-shot" ? item.mode : undefined,
    continuable: typeof item.continuable === "boolean" ? item.continuable : undefined,
    status:
      item.status === "running" || item.status === "queued" || item.status === "needs-input" || item.status === "failed" || item.status === "completed" || item.status === "stopped" || item.status === "unknown"
        ? item.status
        : "idle",
    updatedAt: asString(item.updatedAt, asString(item.time)) || undefined,
    createdAt: asString(item.createdAt) || undefined,
    messageCount: typeof item.messageCount === "number" ? item.messageCount : undefined,
    accepted: item.accepted === true,
    canvasPosition: isRecord(item.canvasPosition) && typeof item.canvasPosition.x === 'number' && typeof item.canvasPosition.y === 'number' ? { x: item.canvasPosition.x, y: item.canvasPosition.y } : null,
    hasMessages: item.hasMessages === true,
    lastRequestId: asString(item.lastRequestId) || undefined,
    replyNotification: item.replyNotification === true,
    lastReplyAt: typeof item.lastReplyAt === 'number' ? item.lastReplyAt : undefined,
    lastReplyRequestId: asString(item.lastReplyRequestId) || undefined,
    seenReplyAt: typeof item.seenReplyAt === 'number' ? item.seenReplyAt : undefined,
  };
}

export function normalizeRun(value: unknown): RunSummary {
  const item = isRecord(value) ? value : {};
  const status = item.status ?? item.activity;
  const normalizedStatus = status === "active" ? "running" : status === "done" ? "completed" : status;
  const progressValue = isRecord(item.progress) ? item.progress : (typeof item.current === "number" || typeof item.total === "number" ? item : undefined);
  return {
    modelSelection: isRecord(item.modelSelection) ? item.modelSelection as unknown as RunSummary["modelSelection"] : undefined,
    id: asString(item.id, asString(item.runId)),
    label: asString(item.label, asString(item.title)) || undefined,
    status: normalizedStatus === "interrupted" || normalizedStatus === "stopping" || normalizedStatus === "queued" || normalizedStatus === "running" || normalizedStatus === "needs-input" || normalizedStatus === "completed" || normalizedStatus === "failed" || normalizedStatus === "stopped" || normalizedStatus === "idle" || normalizedStatus === "unknown" ? normalizedStatus : "unknown",
    source: item.source === "user" || item.source === "action" || item.source === "schedule" || item.source === "agent" ? item.source : undefined,
    noteId: asString(item.noteId) || undefined,
    sessionId: asString(item.sessionId) || undefined,
    parentId: asString(item.parentId) || undefined,
    mode: item.mode === "continuable" || item.mode === "one-shot" ? item.mode : undefined,
    continuable: typeof item.continuable === "boolean" ? item.continuable : undefined,
    progress: progressValue
      ? {
          current: typeof progressValue.current === "number" ? progressValue.current : undefined,
          total: typeof progressValue.total === "number" ? progressValue.total : undefined,
          label: asString(progressValue.label) || undefined,
          detail: asString(progressValue.detail) || undefined,
        }
      : undefined,
    startedAt: asString(item.startedAt) || undefined,
    updatedAt: asString(item.updatedAt) || undefined,
    finishedAt: asString(item.finishedAt) || undefined,
    detail: asString(item.detail, asString(item.message)) || undefined,
    detailTruncated: item.detailTruncated === true,
    detailExpired: item.detailExpired === true,
    detailAvailable: item.detailAvailable === true,
    error: asString(item.error) || undefined,
    stoppable: item.stoppable !== false,
  };
}

export function normalizeNote(value: unknown, index: number): NoteSummary {
  const item = isRecord(value) ? value : {};
  // State/content are detail fields. Preserve their absence so a lightweight
  // desktop projection cannot overwrite a detail object with `undefined`.
  const body = typeof item.body === "string" ? item.body : typeof item.content === "string" ? item.content : undefined;
  const activity = item.activity === "queued" ? "running" : item.activity === "stopped" ? "paused" : item.activity;
  const latestRun = isRecord(item.latestRun) ? normalizeRun(item.latestRun) : undefined;
  const activeRun = isRecord(item.activeRun) ? normalizeRun(item.activeRun) : undefined;
  const kind = item.kind === "view" || item.kind === "code" ? item.kind : "content";
  return {
    id: asString(item.id, asString(item.noteId, `note-${index}`)),
    desktopId: asString(item.desktopId) || undefined,
    title: asString(item.title, asString(item.name, ui("未命名便笺"))),
    presentationLocale: asString(item.presentationLocale) || undefined,
    icon: isRecord(item.icon) ? item.icon as NoteSummary["icon"] : undefined,
    eyebrow: asString(item.eyebrow) || (kind === "view" ? ui("视图") : kind === "code" ? ui("代码") : ui("便笺")),
    summary: asString(item.summary, body ?? "") || undefined,
    ...(body === undefined ? {} : { body }),
    ...(Object.prototype.hasOwnProperty.call(item, "content") && item.content !== undefined ? { content: item.content as JsonValue } : {}),
    ...(Object.prototype.hasOwnProperty.call(item, "state") && item.state !== undefined ? { state: item.state as JsonValue } : {}),
    ...(asString(item.stateRevision) ? { stateRevision: asString(item.stateRevision) } : {}),
    kind,
    activity: activity === "running" || activity === "needs-input" || activity === "failed" || activity === "completed" || activity === "paused" || activity === "unknown" ? activity : "idle",
    pinned: item.pinned === true,
    archived: item.archived === true,
    canvasHidden:item.canvasHidden === true,
    lifecycle: asString(item.codeVersion) ? "ready" : "building",
    candidateVersion: asString(item.candidateVersion) || undefined,
    candidatePreview: asString(item.candidatePreview) || undefined,
    zIndex: asNumber(item.zIndex, 0),
    x: asNumber(item.x, asNumber(item.positionX, 180 + (index % 3) * 360)),
    y: asNumber(item.y, asNumber(item.positionY, 140 + Math.floor(index / 3) * 245)),
    width: asNumber(item.width, NOTE_DEFAULT_WIDTH),
    height: asNumber(item.height, NOTE_DEFAULT_HEIGHT),
    expandedWidth: typeof item.expandedWidth === "number" ? item.expandedWidth : DEFAULT_EXPANDED_WIDTH,
    expandedHeight: fixedExpandedHeight(item.expandedHeight),
    paletteId: isNotePalette(item.paletteId) ? item.paletteId : undefined,
    color: asString(item.color) || undefined,
    updatedAt: asString(item.updatedAt, asString(item.time)) || undefined,
    createdAt: asString(item.createdAt) || undefined,
    revision: asString(item.revision) || undefined,
    sessionId: asString(item.sessionId) || undefined,
    storeRef: asString(item.storeRef, asString(item.stateRef)) || undefined,
    viewUrl: asString(item.viewUrl) || undefined,
    hasCode: item.hasCode === true || isRecord(item.code),
    codeVersion: asString(item.codeVersion) || undefined,
    runtimePreview: isRecord(item.runtimePreview) ? item.runtimePreview as NoteSummary["runtimePreview"] : undefined,
    activeRun,
    latestRun,
    activeRunId: asString(item.activeRunId, activeRun?.id) || undefined,
    progress: isRecord(item.progress) ? normalizeRun({ id: "progress", status: "running", progress: item.progress }).progress : activeRun?.progress,
    followUp: isRecord(item.followUp) ? { enabled: item.followUp.enabled !== false, label: asString(item.followUp.label) || undefined, nextRunAt: asString(item.followUp.nextRunAt) || undefined } : undefined,
    tags: Array.isArray(item.tags) ? item.tags.filter((tag): tag is string => typeof tag === "string") : undefined,
    purpose: asString(item.purpose) || undefined,
  };
}

export function normalizeGroup(value: unknown, index: number): CanvasGroup {
  const item = isRecord(value) ? value : {};
  return {
    id: asString(item.id, asString(item.groupId, `group-${index}`)),
    name: asString(item.name, ui("新范围")),
    x: asNumber(item.x, 100),
    y: asNumber(item.y, 90),
    width: Math.max(220, asNumber(item.width, 600)),
    height: Math.max(160, asNumber(item.height, 360)),
    color: asString(item.color, GROUP_DEFAULT_COLOR),
    noteIds: Array.isArray(item.noteIds) ? item.noteIds.filter((id): id is string => typeof id === "string") : undefined,
  };
}

export function normalizeSchedule(value: unknown, index: number): ScheduleSummary {
  const item = isRecord(value) ? value : {};
  return {
    ...(item.draft === true ? { draft: true } : {}),
    executionStatus: asString(item.executionStatus) || undefined,
    modelSelection: isRecord(item.modelSelection) ? item.modelSelection as unknown as ScheduleSummary["modelSelection"] : null,
    action: asString(item.action) || undefined,
    id: asString(item.id, asString(item.scheduleId, `schedule-${index}`)),
    name: asString(item.name, ui("未命名计划")),
    noteId: asString(item.noteId) || undefined,
    status: item.status === "paused" || item.status === "completed" || item.status === "failed" || item.status === "unknown" ? item.status : "active",
    ...(item.pausedReason === "note-paused" ? { pausedReason: "note-paused" as const } : {}),
    ...(item.internal === true ? { internal: true } : {}),
    rule: asString(item.rule, asString(item.when)) || undefined,
    timeZone: asString(item.timeZone) || undefined,
    nextRunAt: asString(item.nextRunAt) || undefined,
    lastRunAt: asString(item.lastRunAt) || undefined,
    lastResult: asString(item.lastResult) || undefined,
    prompt: asString(item.prompt) || undefined,
    updatedAt: asString(item.updatedAt) || undefined,
  };
}

export function normalizeNotification(value: unknown, index: number): NotificationSummary {
  const item = isRecord(value) ? value : {};
  const kind = item.kind;
  const rawTarget = isRecord(item.target) ? item.target : undefined;
  const targetType = rawTarget?.type;
  const target = rawTarget && (targetType === "conversation" || targetType === "note" || targetType === "execution" || targetType === "file" || targetType === "connection" || targetType === "comment" || targetType === "schedule") && typeof rawTarget.id === "string"
    ? { type: targetType, id: rawTarget.id, ...(typeof rawTarget.path === "string" ? { path: rawTarget.path } : {}) } as NotificationTarget
    : undefined;
  return {
    id: asString(item.id, asString(item.notificationId, `notification-${index}`)),
    key: asString(item.key) || undefined,
    kind: notificationKind(kind),
    sourceStatus: asString(item.sourceStatus) || undefined,
    occurrenceId: asString(item.occurrenceId),
    homeMessage: isRecord(item.homeMessage) && asString(item.homeMessage.sessionId) && asString(item.homeMessage.messageId)
      ? { sessionId: asString(item.homeMessage.sessionId), messageId: asString(item.homeMessage.messageId) } : undefined,
    occurredAt: asString(item.occurredAt),
    summary: briefReply(asString(item.summary) || plainSummary(asString(item.body, asString(item.message)))),
    archivedAt: asString(item.archivedAt) || undefined,
    clearedAt: asString(item.clearedAt) || undefined,
    rawTarget: item.rawTarget as NotificationSummary['rawTarget'] ?? item.target as NotificationSummary['rawTarget'],
    title: (() => {
      const rawTitle = asString(item.title, ui("工作台通知"));
      return uiLocale().startsWith('zh')
        ? rawTitle.replace(/:\s*This turn needs your attention$/i, '：这轮对话需要你处理')
        : rawTitle;
    })(),
    body: asString(item.body, asString(item.message)) || undefined,
    bodyLoaded: item.bodyLoaded === true,
    createdAt: asString(item.createdAt, asString(item.time)) || undefined,
    readAt: asString(item.readAt) || undefined,
    resolvedAt: asString(item.resolvedAt) || undefined,
    noteId: asString(item.noteId) || undefined,
    scheduleId: asString(item.scheduleId) || undefined,
    sessionId: asString(item.sessionId) || undefined,
    runId: asString(item.runId) || undefined,
    source: ['schedule', 'note', 'connection', 'conversation', 'system'].includes(String(item.source)) ? item.source as NotificationSummary['source'] : undefined,
    href: asString(item.href) || undefined,
    target,
  };
}

/**
 * Normalizes a snapshot response. Absent sections stay absent: the host may
 * answer with only the sections whose revision moved, and the caller merges
 * them into what it already holds.
 */

export function normalizeSnapshot(value: unknown): WorkbenchSnapshot {
  const item = isRecord(value) ? value : {};
  const notes = Array.isArray(item.notes) ? item.notes.map(normalizeNote) : undefined;
  const sessions = Array.isArray(item.sessions) ? item.sessions.map((session) => normalizeSession(session)) : undefined;
  const groups = Array.isArray(item.groups) ? item.groups.map(normalizeGroup) : undefined;
  const schedules = Array.isArray(item.schedules) ? item.schedules.map(normalizeSchedule) : undefined;
  const notifications = Array.isArray(item.notifications) ? item.notifications.map(normalizeNotification) : undefined;
  const runs = Array.isArray(item.runs) ? item.runs.map(normalizeRun).filter((run) => run.id) : undefined;
  const skillConnections: SkillConnectionSummary[] | undefined = Array.isArray(item.skillConnections) ? item.skillConnections.filter(isRecord).map(relation => ({
    id: asString(relation.id), name: asString(relation.name), goal: asString(relation.goal),
    nodeIds: Array.isArray(relation.nodeIds) ? relation.nodeIds.filter((id): id is string => typeof id === 'string') : [],
    ...(Array.isArray(relation.subscribedNodeIds) ? { subscribedNodeIds: relation.subscribedNodeIds.filter((id): id is string => typeof id === 'string') } : {}),
    ...(Array.isArray(relation.activeSourceNodeIds) ? { activeSourceNodeIds: relation.activeSourceNodeIds.filter((id): id is string => typeof id === 'string') } : {}),
    ...(Array.isArray(relation.activeTargetNodeIds) ? { activeTargetNodeIds: relation.activeTargetNodeIds.filter((id): id is string => typeof id === 'string') } : {}),
    ...(typeof relation.activeFlow === 'boolean' ? { activeFlow: relation.activeFlow } : {}),
    enabled: relation.enabled === true, archived: relation.archived === true, revision: asString(relation.revision),
    status: (relation.status === 'running' || relation.status === 'needs-input' || relation.status === 'failed' ? relation.status : 'idle') as SkillConnectionSummary['status'],
    latestTitle: asString(relation.latestTitle) || undefined,
  })).filter(relation => relation.id && relation.nodeIds.length >= 1) : undefined;
  return {
    desktopId: asString(item.desktopId) || undefined,
    ...(isRecord(item.workspace)
      ? {
          workspace: {
            id: asString(item.workspace.id) || undefined,
            name: asString(item.workspace.name, "Worka"),
            subtitle: asString(item.workspace.subtitle) || undefined,
            autoHideChatIcons: item.workspace.autoHideChatIcons === true,
            ...(typeof item.workspace.homeEnabled === 'boolean' ? { homeEnabled: item.workspace.homeEnabled } : {}),
            mobileGestureHintSeen: item.workspace.mobileGestureHintSeen === true,
            updatedAt: asString(item.workspace.updatedAt) || undefined,
          },
        }
      : {}),
    ...(notes ? { notes } : {}),
    ...(groups ? { groups } : {}),
    ...(sessions ? { sessions } : {}),
    ...(typeof item.sessionsNextCursor === 'string' ? {sessionsNextCursor:item.sessionsNextCursor} : {}),
    ...(schedules ? { schedules } : {}),
    ...(Array.isArray(item.triggers) ? { triggers: item.triggers as WorkbenchSnapshot['triggers'] } : {}),
    ...(notifications ? { notifications } : {}),
    ...(runs ? { runs } : {}),
    ...(skillConnections ? { skillConnections } : {}),
    ...(Array.isArray(item.interactions) ? { interactions: item.interactions.filter(isRecord).map((interaction): SessionInteraction => ({
      id: asString(interaction.id), sessionId: asString(interaction.sessionId) || undefined,
      ...(notificationOwner(interaction.notificationOwner) ? { notificationOwner: notificationOwner(interaction.notificationOwner) } : {}),
      ...(boundedIdentity(interaction.notificationSessionId) ? { notificationSessionId: boundedIdentity(interaction.notificationSessionId) } : {}),
      ...(typeof interaction.createdAt === 'number' && Number.isFinite(interaction.createdAt) && interaction.createdAt >= 0 ? { createdAt: interaction.createdAt } : {}),
      kind: interaction.kind === 'approval' || interaction.kind === 'question' || interaction.kind === 'control' ? interaction.kind : 'input',
      prompt: asString(interaction.prompt, asString(interaction.title)),
      status: interaction.status === 'answered' || interaction.status === 'expired' || interaction.status === 'failed' ? interaction.status : 'pending',
    })).filter(interaction => interaction.id) } : {}),
    ...(isRecord(item.revisions) ? { revisions: item.revisions as Record<string, number> } : {}),
    ...(item.unchanged === true ? { unchanged: true } : {}),
    serverTime: asString(item.serverTime) || undefined,
  };
}

export const NOTE_DEFAULT_WIDTH = 310;

export const NOTE_DEFAULT_HEIGHT = 190;

export const GROUP_DEFAULT_COLOR = "#94a3b8";
// A cached view boots in a few milliseconds; waiting avoids a skeleton flash on
// every canvas paint while still covering the slower first build of a note.

export const NOTE_VIEW_LOADING_DELAY_MS = 140;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function asString(value: unknown, fallback = "") {
  return typeof value === "string" ? value : fallback;
}

export function asNumber(value: unknown, fallback: number) {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

export function displayTime(value?: string) {
  if (!value) return ui("时间未记录");
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString(uiLocale(), { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

export function relativeTime(value?: string) {
  if (!value) return ui("刚刚");
  const date = new Date(value).getTime();
  if (!Number.isFinite(date)) return ui("刚刚");
  const delta = Math.round((Date.now() - date) / 60_000);
  if (delta < 1) return ui("刚刚");
  if (delta < 60) return new Intl.RelativeTimeFormat(uiLocale(), { numeric: 'auto' }).format(-delta, 'minute');
  if (delta < 24 * 60) return new Intl.RelativeTimeFormat(uiLocale(), { numeric: 'auto' }).format(-Math.floor(delta / 60), 'hour');
  return new Intl.RelativeTimeFormat(uiLocale(), { numeric: 'auto' }).format(-Math.floor(delta / (24 * 60)), 'day');
}

export function scheduleTimeToLocal(at: string, schedTz: string): string {
  try {
    const [hour, minute] = at.split(":").map(Number);
    const now = new Date();
    const naive = new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate(), hour, minute));
    const tzParts = new Intl.DateTimeFormat("en-US", { timeZone: schedTz, hour12: false, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).formatToParts(naive);
    const tp = Object.fromEntries(tzParts.map((x) => [x.type, Number(x.value)]));
    const tzAsUtc = Date.UTC(tp.year, tp.month - 1, tp.day, tp.hour === 24 ? 0 : tp.hour, tp.minute);
    const offset = tzAsUtc - naive.getTime();
    const utcInstant = new Date(naive.getTime() - offset);
    return utcInstant.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false });
  } catch {
    return at;
  }
}

export function formatScheduleRule(rule?: string, timeZone?: string) {
  if (!rule) return ui("未设置规则");
  const trimmed = rule.trim();
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(trimmed)) return ui("一次 {p0}（{p1}）", { p0: trimmed, p1: timeZone ?? "UTC" });
  const weekly = parseWeeklyTime(trimmed);
  if (weekly) {
    // Label the source zone. The separately shown next occurrence uses the viewer's local day and time.
    const locale = uiLocale();
    const weekday = new Intl.DateTimeFormat(locale, { weekday: locale.startsWith('en') ? 'long' : 'short', timeZone: 'UTC' })
      .format(Date.UTC(2023, 0, 1 + weekly.weekday)); // January 1, 2023 was a Sunday.
    return ui("每{p0} {p1}（{p2}）", { p0: weekday, p1: weekly.at, p2: timeZone ?? 'UTC' });
  }
  // Case 1: HH:mm (daily fixed time)
  if (/^\d{2}:\d{2}$/.test(trimmed)) {
    const userTz = typeof Intl !== "undefined" ? Intl.DateTimeFormat().resolvedOptions().timeZone : "Asia/Shanghai";
    const schedTz = timeZone || "UTC";
    if (schedTz !== userTz) {
      const localTimeStr = scheduleTimeToLocal(trimmed, schedTz);
      return ui("每天 {p0}（{p1} {p2}）", { p0: localTimeStr, p1: schedTz, p2: trimmed });
    }
    return ui("每天 {p0}", { p0: trimmed });
  }
  // Case 2: every N (minutes|hours|seconds)
  const match = /^every\s+(\d+(?:\.\d+)?)\s*(minutes?|hours?|seconds?)$/i.exec(trimmed);
  if (match) {
    const num = Number(match[1]);
    const shown = Math.round(num * 10) / 10;
    const unit = match[2].toLowerCase();
    if (unit.startsWith("second")) {
      return ui("每 {p0} 秒执行", { p0: shown });
    }
    if (unit.startsWith("hour")) {
      return shown === 1 ? ui("每小时执行") : ui("每 {p0} 小时执行", { p0: shown });
    }
    if (unit.startsWith("minute")) {
      if (num === 1440) return ui("每天执行一次");
      if (num % 60 === 0 && num >= 60) return ui("每 {p0} 小时执行", { p0: num / 60 });
      return ui("每 {p0} 分钟执行", { p0: shown });
    }
  }
  return rule;
}

const CJK = /[\u3400-\u9fff]/;
const NETWORK_FAILURE = /failed to fetch|networkerror|load failed|network request failed|err_connection|econnrefused/i;
const IPC_FAILURE_PREFIX = /^Error invoking remote method '[^']+': (?:[A-Za-z0-9_$]*Error: )?/;

/** What a person can read from a failure: its first line, without stack traces or long internal English. */
function errorDetail(cause: unknown) {
  const raw = cause instanceof WorkbenchApiError || cause instanceof Error ? cause.message : typeof cause === "string" ? cause : "";
  // A note that imports a file its package does not contain: say which file, not the bundler's dump.
  const missing = /Could not resolve: "([^"]+)"/.exec(raw)?.[1];
  if (missing) return ui("缺少文件 {p0}，分享包可能不完整", { p0: missing });
  const message = raw.split("\n")[0]!.trim().replace(IPC_FAILURE_PREFIX, "").trim();
  if (!message) return "";
  if (NETWORK_FAILURE.test(message)) return ui("连不上 Worka，请确认它还在运行");
  if (/[{}<>]/.test(message) || (!CJK.test(message) && !ui.authored(message) && message.length > 80)) return "";
  return message;
}

/** A failure in plain words: the cause when it already reads naturally, else the fallback with a short hint. */
export function errorMessage(cause: unknown, fallback = ui("操作没有完成，请重试")) {
  // Localized API errors already have presentation copy, including guidance for uncertain writes.
  if (cause instanceof WorkbenchApiError && typeof cause.cause === 'string') return cause.message;
  const raw = errorDetail(cause);
  if (!raw) return fallback;
  const detail = ui.known(raw);
  if (detail !== raw || (!CJK.test(detail) && ui.authored(detail))) return detail;
  if (CJK.test(detail)) return chineseUi() ? detail : fallback;
  return withReason(fallback, detail);
}

/** A failure whose consequence matters more than its cause: say what happened, then why. */
export function failureMessage(lead: string, cause: unknown) {
  const raw = cause instanceof WorkbenchApiError && typeof cause.cause === 'string' ? cause.message : errorDetail(cause);
  const detail = ui.known(raw);
  return detail && (chineseUi() || !CJK.test(detail)) ? withReason(lead, detail) : lead;
}

const chineseUi = () => uiLocale().startsWith("zh");
const withReason = (lead: string, reason: string) => chineseUi() ? `${lead}（${reason}）` : `${lead} (${reason})`;

/** Status tones shared by every badge, dot and tile (design/language.md 状态语义). */
export type StatusTone = "neutral" | "accent" | "success" | "warning" | "danger";

/** One label and tone for a schedule wherever it is listed. */
export function scheduleStatusView(schedule: Pick<ScheduleSummary, "status" | "draft">): { label: string; tone: StatusTone } {
  if (schedule.draft) return { label: ui("草稿"), tone: "accent" };
  switch (schedule.status) {
    case "active": return { label: ui("已启用"), tone: "success" };
    case "paused": return { label: ui("已暂停"), tone: "warning" };
    case "completed": return { label: ui("已完成"), tone: "neutral" };
    case "unknown": return { label: ui("待核对"), tone: "neutral" };
    default: return { label: ui("失败"), tone: "danger" };
  }
}

export function activityLabel(activity?: NoteSummary["activity"]) {
  switch (activity) {
    case "running":
      return ui("运行中");
    case "needs-input":
      return ui("等你回复");
    case "failed":
      return ui("运行失败");
    case "completed":
      return ui("已完成");
    case "paused":
      return ui("已暂停");
    case "unknown":
      return ui("待核对");
    default:
      return ui("已就绪");
  }
}

export function statusLabel(status: RunSummary["status"]) {
  switch (status) {
    case "interrupted": return ui("已中断");
    case "stopping": return ui("正在停止");
    case "idle":
      return ui("已就绪");
    case "queued":
      return ui("排队中");
    case "running":
      return ui("运行中");
    case "needs-input":
      return ui("等你回复");
    case "completed":
      return ui("本轮结束");
    case "failed":
      return ui("失败");
    case "stopped":
      return ui("已停止");
    case "unknown":
      return ui("结果未知");
  }
}

export function getProgressPercent(progress?: RunSummary["progress"]) {
  if (!progress?.total || progress.total <= 0 || progress.current === undefined) return undefined;
  return Math.min(100, Math.max(0, (progress.current / progress.total) * 100));
}

export function truncate(value: string, max = 130) {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

export function formatValue(value: unknown, max = 90) {
  if (typeof value === "string") return truncate(value, max);
  try { return truncate(JSON.stringify(value), max); } catch { return ui("已更新"); }
}

export function safeHref(value: string) {
  return externalHref(value, window.location.href);
}
